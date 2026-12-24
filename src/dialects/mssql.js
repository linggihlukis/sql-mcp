import sql from 'mssql';
import { AppError } from '../errors.js';
import { createReadOnlyGuard, extractTableReferences, splitQualifiedName } from './syntax.js';

const IDENTIFIER_PART = /^[A-Za-z_][A-Za-z0-9_$#@]*$/;

export const MSSQL_CONFIG = Object.freeze({
  defaultPort: 1433,
  allowEmptyPassword: false,
  optionKeys: Object.freeze(['encrypt', 'trustServerCertificate', 'enableArithAbort']),
  optionDefaults: Object.freeze({ encrypt: false, trustServerCertificate: true, enableArithAbort: true }),
});

const DEFAULT_SCHEMA = 'dbo';

const MSSQL_SYNTAX = Object.freeze({
  lineComments: Object.freeze(['--']),
  blockComment: Object.freeze({ open: '/*', close: '*/' }),
  identifierQuotes: Object.freeze([Object.freeze({ open: '[', close: ']' })]),
  stringQuotes: Object.freeze([
    Object.freeze({ quote: "'", doubled: true }),
    Object.freeze({ quote: '"', doubled: true }),
  ]),
  wordChars: /[A-Za-z0-9_$#@]/,
  wordStart: /[A-Za-z_]/,
  allowedFirstWords: Object.freeze(['SELECT', 'WITH', 'VALUES', 'TABLE', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC']),
  depthZeroBanned: Object.freeze(['INTO', 'OPENROWSET', 'OPENDATASOURCE', 'USE']),
  withBanned: Object.freeze(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'EXEC', 'EXECUTE']),
});

export const assertReadOnlyQuery = createReadOnlyGuard(MSSQL_SYNTAX);

function extractReferences(sqlText) {
  return extractTableReferences(sqlText, MSSQL_SYNTAX);
}

export function classifyQueryError(message, sqlText) {
  if (typeof message !== 'string') return null;
  const invalidColumn = /Invalid column name '([^']+)'/i.exec(message);
  if (invalidColumn) {
    return {
      kind: 'invalid_column',
      missing: invalidColumn[1],
      tables: extractReferences(sqlText),
    };
  }
  const invalidObject = /Invalid object name '([^']+)'/i.exec(message);
  if (invalidObject) {
    return {
      kind: 'invalid_object',
      missing: invalidObject[1],
      ...splitQualifiedName(invalidObject[1]),
    };
  }
  return null;
}

export function quoteIdentifier(identifier, field = 'identifier') {
  if (typeof identifier !== 'string' || !IDENTIFIER_PART.test(identifier)) {
    throw new AppError(`Invalid ${field} "${identifier}".`, { code: 'INVALID_IDENTIFIER' });
  }
  return `[${identifier.replaceAll(']', ']]')}]`;
}

export function quoteMultipartIdentifier(identifier, field = 'identifier') {
  if (typeof identifier !== 'string' || identifier.trim() === '') {
    throw new AppError(`Invalid ${field}.`, { code: 'INVALID_IDENTIFIER' });
  }
  const parts = identifier.split('.');
  if (parts.length < 1 || parts.length > 3 || parts.some((part) => !IDENTIFIER_PART.test(part))) {
    throw new AppError(`Invalid ${field} "${identifier}".`, { code: 'INVALID_IDENTIFIER' });
  }
  return parts.map((part) => quoteIdentifier(part, field)).join('.');
}

function buildPoolConfig(connection, database) {
  return {
    server: connection.host,
    port: connection.port,
    database: database || connection.database,
    user: connection.username,
    password: connection.password,
    connectionTimeout: connection.connection_timeout_ms,
    requestTimeout: connection.query_timeout_ms,
    options: connection.options,
    pool: {
      max: 5,
      min: 0,
      idleTimeoutMillis: 30_000,
    },
  };
}

function columnType(column) {
  const typeName = column.type?.declaration || column.type?.name || column.type;
  return typeof typeName === 'string' ? typeName.toLowerCase() : String(typeName ?? 'unknown');
}

/**
 * Column descriptors for the first recordset.
 *
 * `mssql` describes columns in two shapes and this function is the one place that knows both.
 * Object mode gives a map keyed by column name. `arrayRowMode` gives an array with one entry per
 * recordset, each entry holding that recordset's descriptors in order.
 */
export function columnDescriptors(columns) {
  if (Array.isArray(columns)) {
    const recordsetColumns = Array.isArray(columns[0]) ? columns[0] : columns;
    return recordsetColumns.map((metadata, index) => ({
      name: metadata?.name || `column_${index + 1}`,
      data_type: columnType(metadata ?? {}),
      default_value: null,
      is_nullable: metadata?.nullable ?? null,
      is_primary_key: false,
      is_foreign_key: false,
    }));
  }
  return Object.entries(columns ?? {}).map(([name, metadata]) => ({
    name,
    data_type: columnType(metadata ?? {}),
    default_value: null,
    // Streaming hands back this object shape, and its metadata does carry `nullable`.
    is_nullable: typeof metadata?.nullable === 'boolean' ? metadata.nullable : null,
    is_primary_key: false,
    is_foreign_key: false,
  }));
}

/**
 * Runs one statement, keeping at most `rowLimit` rows while counting every row the server sent.
 *
 * Rows stream rather than buffer, so a statement with no bound of its own cannot exhaust the
 * process's memory. The count stays exact, which keeps `truncated` exact: the cap decides what a
 * caller receives, and the count decides whether it was cut.
 */
async function runQuery(pool, sqlText, { rowLimit } = {}) {
  const request = pool.request();
  request.stream = true;
  const keep = Number.isInteger(rowLimit) && rowLimit > 0 ? rowLimit : Number.POSITIVE_INFINITY;
  return await new Promise((resolve, reject) => {
    let columns = [];
    const rows = [];
    let totalRows = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    request.on('recordset', (descriptors) => {
      columns = columnDescriptors(descriptors);
    });
    request.on('row', (row) => {
      totalRows += 1;
      if (rows.length < keep && columns.length > 0) {
        rows.push(columns.map((column) => row[column.name]));
      }
    });
    request.on('error', fail);
    request.on('done', () => {
      if (settled) return;
      settled = true;
      resolve({ columns, rows, totalRows });
    });
    try {
      request.query(sqlText);
    } catch (error) {
      fail(error);
    }
  });
}

async function runPlan(pool, { sql: text, params = {} } = {}, { timeout } = {}) {
  const request = pool.request();
  for (const [name, value] of Object.entries(params)) request.input(name, value);
  if (Number.isFinite(timeout) && timeout > 0) request.timeout = timeout;
  const result = await request.query(text);
  return result.recordset ?? [];
}

async function runPlanSets(pool, { sql: text, params = {} } = {}, { timeout } = {}) {
  const request = pool.request();
  for (const [name, value] of Object.entries(params)) request.input(name, value);
  if (Number.isFinite(timeout) && timeout > 0) request.timeout = timeout;
  const result = await request.query(text);
  return result.recordsets ?? (result.recordset ? [result.recordset] : []);
}

async function listDatabases(pool) {
  const result = await pool.request().query(`
        SELECT name
        FROM sys.databases
        ORDER BY name;
      `);
  return result.recordset.map((row) => row.name);
}

// Object names only. list_tables answers a question about objects, so it must not join columns:
// the full catalog query returns one row per column (3,622 on Uranus) to produce 178 objects, and
// it runs two OUTER APPLY blocks that no caller of this query reads.
function objectsPlan(scope, { includeMetadata = false, limit } = {}) {
  const bounded = Number.isInteger(limit) && limit > 0;
  const top = bounded ? 'TOP (@limit)' : '';
  const params = { schema: scope.schema };
  if (bounded) params.limit = limit;
  if (!includeMetadata) {
    return {
      sql: `
        SELECT ${top}
          s.name AS schema_name,
          o.name AS object_name,
          o.type_desc AS object_type
        FROM sys.objects o
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        WHERE o.type IN ('U', 'V')
          AND s.name = @schema
        ORDER BY s.name, o.name;
      `,
      params,
    };
  }
  return {
    sql: `
      SELECT ${top}
        s.name AS schema_name,
        o.name AS object_name,
        o.type_desc AS object_type,
        p.row_estimate,
        ep.value AS comment
      FROM sys.objects o
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      LEFT JOIN (
        SELECT object_id, SUM(rows) AS row_estimate
        FROM sys.partitions
        WHERE index_id IN (0, 1)
        GROUP BY object_id
      ) p ON p.object_id = o.object_id
      LEFT JOIN sys.extended_properties ep
        ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
      WHERE o.type IN ('U', 'V')
        AND s.name = @schema
      ORDER BY s.name, o.name;
    `,
    params,
  };
}

// One row per object. get_schema_summary used to read the full column catalog and group it in JS,
// which sent one row per column to produce one entry per object.
function summaryPlan(scope) {
  return {
    sql: `
      SELECT
        s.name AS schema_name,
        o.name AS object_name,
        o.type_desc AS object_type,
        COUNT(c.column_id) AS column_count
      FROM sys.objects o
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      LEFT JOIN sys.columns c ON c.object_id = o.object_id
      WHERE o.type IN ('U', 'V')
        AND s.name = @schema
      GROUP BY s.name, o.name, o.type_desc
      ORDER BY s.name, o.name;
    `,
    params: { schema: scope.schema },
  };
}

function catalogPlan(scope, { table, pattern, tables, limit } = {}) {
  const bounded = Number.isInteger(limit) && limit > 0;
  const top = bounded ? 'TOP (@limit)' : '';
  const params = { schema: scope.schema };
  const tableClause = table ? 'AND o.name = @table' : '';
  if (table) params.table = table;
  const patternClause = pattern ? 'AND c.name LIKE @pattern' : '';
  if (pattern) params.pattern = `%${pattern}%`;
  const tableFilterClause = tables?.length
    ? `AND o.name IN (${tables.map((_, index) => `@table${index}`).join(', ')})`
    : '';
  tables?.forEach((name, index) => {
    params[`table${index}`] = name;
  });
  if (bounded) params.limit = limit;
  return {
    sql: `
      SELECT ${top}
        s.name AS schema_name,
        o.name AS object_name,
        o.type_desc AS object_type,
        c.name AS column_name,
        ty.name AS data_type,
        c.max_length,
        c.is_nullable,
        dc.definition AS default_definition,
        CASE WHEN pk.column_id IS NULL THEN CAST(0 AS bit) ELSE CAST(1 AS bit) END AS is_primary_key,
        CASE WHEN fk.parent_column_id IS NULL THEN CAST(0 AS bit) ELSE CAST(1 AS bit) END AS is_foreign_key,
        fk.referenced_schema_name,
        fk.referenced_object_name,
        fk.referenced_column_name
      FROM sys.objects o
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      LEFT JOIN sys.columns c ON c.object_id = o.object_id
      LEFT JOIN sys.types ty ON ty.user_type_id = c.user_type_id
      LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
      OUTER APPLY (
        SELECT ic.column_id
        FROM sys.indexes i
        JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        WHERE i.object_id = o.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id
      ) pk
      OUTER APPLY (
        SELECT
          fkc.parent_column_id,
          rs.name AS referenced_schema_name,
          ro.name AS referenced_object_name,
          rc.name AS referenced_column_name
        FROM sys.foreign_key_columns fkc
        JOIN sys.objects ro ON ro.object_id = fkc.referenced_object_id
        JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
        JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE fkc.parent_object_id = o.object_id AND fkc.parent_column_id = c.column_id
      ) fk
      WHERE o.type IN ('U', 'V')
        AND s.name = @schema
        ${tableClause}
        ${patternClause}
        ${tableFilterClause}
      ORDER BY s.name, o.name, c.column_id;
    `,
    params,
  };
}

function previewPlan(scope, limit) {
  const safeSchema = quoteIdentifier(scope.schema, 'schema');
  const safeTable = quoteIdentifier(scope.table, 'table');
  const rowLimit = Number.isInteger(limit) && limit > 0 ? limit : 100;
  return { sql: `SELECT TOP (${rowLimit}) * FROM ${safeSchema}.${safeTable};`, params: {} };
}

// The tools coerce these three with Boolean(), and Boolean('NO') is true, so the dialect is the one
// place a string cannot leak through as a false positive.
function mapCatalogRows(rows) {
  return rows.map((row) => ({
    schema_name: row.schema_name,
    object_name: row.object_name,
    object_type: row.object_type,
    column_name: row.column_name,
    data_type: row.data_type,
    max_length: row.max_length,
    is_nullable: Boolean(row.is_nullable),
    default_definition: row.default_definition,
    is_primary_key: Boolean(row.is_primary_key),
    is_foreign_key: Boolean(row.is_foreign_key),
    referenced_schema_name: row.referenced_schema_name,
    referenced_object_name: row.referenced_object_name,
    referenced_column_name: row.referenced_column_name,
  }));
}

async function describeTableMetadata(pool, scope, table) {
  const sets = await runPlanSets(pool, {
    sql: `
      SELECT
        c.column_id,
        c.name AS column_name,
        ty.name AS data_type,
        c.max_length,
        c.is_nullable,
        dc.definition AS default_definition,
        c.is_identity,
        c.is_computed,
        CAST(CASE WHEN EXISTS (
          SELECT 1 FROM sys.indexes i
          JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
          WHERE i.object_id = o.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id
        ) THEN 1 ELSE 0 END AS bit) AS is_primary_key,
        cep.value AS comment
      FROM sys.objects o
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      JOIN sys.columns c ON c.object_id = o.object_id
      LEFT JOIN sys.types ty ON ty.user_type_id = c.user_type_id
      LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
      LEFT JOIN sys.extended_properties cep
        ON cep.class = 1 AND cep.major_id = c.object_id AND cep.minor_id = c.column_id AND cep.name = 'MS_Description'
      WHERE o.type IN ('U', 'V') AND s.name = @schema AND o.name = @table
      ORDER BY c.column_id;

      SELECT
        i.name AS index_name,
        i.type_desc AS index_type,
        i.is_unique,
        i.is_primary_key,
        i.is_unique_constraint,
        i.filter_definition,
        c.name AS column_name,
        ic.is_included_column,
        ic.key_ordinal,
        ic.index_column_id
      FROM sys.indexes i
      JOIN sys.objects o ON o.object_id = i.object_id
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE s.name = @schema AND o.name = @table AND i.index_id > 0 AND i.name IS NOT NULL
      ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id;

      SELECT
        kc.name AS constraint_name,
        kc.type_desc AS constraint_type,
        c.name AS column_name,
        ic.key_ordinal
      FROM sys.key_constraints kc
      JOIN sys.objects o ON o.object_id = kc.parent_object_id
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE s.name = @schema AND o.name = @table
      ORDER BY kc.name, ic.key_ordinal;

      SELECT
        cc.name AS constraint_name,
        cc.definition
      FROM sys.check_constraints cc
      JOIN sys.objects o ON o.object_id = cc.parent_object_id
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      WHERE s.name = @schema AND o.name = @table
      ORDER BY cc.name;

      SELECT
        fk.name AS constraint_name,
        pc.name AS column_name,
        rs.name AS referenced_schema,
        ro.name AS referenced_table,
        rc.name AS referenced_column,
        fkc.constraint_column_id
      FROM sys.foreign_keys fk
      JOIN sys.objects o ON o.object_id = fk.parent_object_id
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
      JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
      JOIN sys.objects ro ON ro.object_id = fkc.referenced_object_id
      JOIN sys.schemas rs ON rs.schema_id = ro.schema_id
      JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
      WHERE s.name = @schema AND o.name = @table
      ORDER BY fk.name, fkc.constraint_column_id;

      SELECT
        o.name AS table_name,
        o.type_desc AS object_type,
        p.row_estimate,
        ep.value AS comment
      FROM sys.objects o
      JOIN sys.schemas s ON s.schema_id = o.schema_id
      LEFT JOIN (
        SELECT object_id, SUM(rows) AS row_estimate
        FROM sys.partitions
        WHERE index_id IN (0, 1)
        GROUP BY object_id
      ) p ON p.object_id = o.object_id
      LEFT JOIN sys.extended_properties ep
        ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
      WHERE o.type IN ('U', 'V') AND s.name = @schema AND o.name = @table;
    `,
    params: { schema: scope.schema, table },
  });
  const [columns, indexRows, keyRows, checkRows, foreignKeyRows, tableRows] = sets;
  const indexes = new Map();
  for (const row of indexRows ?? []) {
    const index = indexes.get(row.index_name) || {
      name: row.index_name,
      type: String(row.index_type || 'unknown').toLowerCase(),
      unique: Boolean(row.is_unique),
      primary_key: Boolean(row.is_primary_key),
      unique_constraint: Boolean(row.is_unique_constraint),
      ...(row.filter_definition ? { filter: row.filter_definition } : {}),
      key_columns: [],
      included_columns: [],
    };
    if (row.is_included_column) index.included_columns.push(row.column_name);
    else index.key_columns.push(row.column_name);
    indexes.set(row.index_name, index);
  }
  const constraints = [];
  const keyConstraints = new Map();
  for (const row of keyRows ?? []) {
    const constraint = keyConstraints.get(row.constraint_name) || {
      name: row.constraint_name,
      type: String(row.constraint_type || '').toLowerCase().includes('primary') ? 'primary_key' : 'unique',
      columns: [],
    };
    constraint.columns.push(row.column_name);
    keyConstraints.set(row.constraint_name, constraint);
  }
  constraints.push(...keyConstraints.values());
  for (const row of checkRows ?? []) {
    constraints.push({ name: row.constraint_name, type: 'check', definition: row.definition });
  }
  const foreignKeys = new Map();
  for (const row of foreignKeyRows ?? []) {
    const constraint = foreignKeys.get(row.constraint_name) || {
      name: row.constraint_name,
      type: 'foreign_key',
      columns: [],
    };
    constraint.columns.push({
      column: row.column_name,
      referenced_schema: row.referenced_schema,
      referenced_table: row.referenced_table,
      referenced_column: row.referenced_column,
    });
    foreignKeys.set(row.constraint_name, constraint);
  }
  constraints.push(...foreignKeys.values());
  const tableRow = (tableRows ?? [])[0] ?? {};
  return {
    columns: (columns ?? []).map((row) => ({
      name: row.column_name,
      nullable: Boolean(row.is_nullable),
      primary_key: Boolean(row.is_primary_key),
      type: String(row.data_type || 'unknown').toLowerCase(),
      ...(row.default_definition ? { default: row.default_definition } : {}),
      identity: Boolean(row.is_identity),
      computed: Boolean(row.is_computed),
      ...(row.comment ? { comment: row.comment } : {}),
    })),
    indexes: [...indexes.values()],
    constraints,
    row_estimate: tableRow.row_estimate == null ? null : Number(tableRow.row_estimate),
    comment: tableRow.comment ?? null,
  };
}

function xmlAttr(attrs, name) {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attrs);
  return match ? match[1] : null;
}

function parseShowPlanSummary(xml) {
  const costMatches = [...xml.matchAll(/<StmtSimple\b[^>]*StatementSubTreeCost="([^"]+)"/g)];
  const estimatedCost = costMatches.reduce((sum, match) => {
    const value = Number(match[1]);
    return Number.isFinite(value) ? sum + value : sum;
  }, 0);
  const operations = [...xml.matchAll(/<RelOp\b([^>]*)>/g)]
    .map((match) => {
      const attrs = match[1];
      const physicalOp = xmlAttr(attrs, 'PhysicalOp');
      if (!physicalOp) return null;
      return {
        node_id: Number(xmlAttr(attrs, 'NodeId')),
        physical_op: physicalOp,
        logical_op: xmlAttr(attrs, 'LogicalOp'),
        estimated_rows: Number(xmlAttr(attrs, 'EstimateRows')),
        estimated_io: Number(xmlAttr(attrs, 'EstimateIO')),
        estimated_cpu: Number(xmlAttr(attrs, 'EstimateCPU')),
        estimated_subtree_cost: Number(xmlAttr(attrs, 'EstimatedTotalSubtreeCost')),
      };
    })
    .filter(Boolean)
    .sort((left, right) => right.estimated_subtree_cost - left.estimated_subtree_cost)
    .slice(0, 5);
  const missingIndexes = [];
  for (const group of xml.matchAll(/<MissingIndexGroup\b([^>]*)>([\s\S]*?)<\/MissingIndexGroup>/g)) {
    const body = group[2];
    const missing = /<MissingIndex\b([^>]*)>/.exec(body);
    const tableAttrs = missing ? missing[1] : '';
    const columns = [];
    for (const columnGroup of body.matchAll(/<ColumnGroup\b([^>]*)>([\s\S]*?)<\/ColumnGroup>/g)) {
      const usage = xmlAttr(columnGroup[1], 'Usage');
      for (const column of columnGroup[2].matchAll(/<Column\b([^>]*)\/?>/g)) {
        columns.push({ usage, name: xmlAttr(column[1], 'Name') });
      }
    }
    missingIndexes.push({
      impact: Number(xmlAttr(group[1], 'Impact')),
      database: xmlAttr(tableAttrs, 'Database'),
      schema: xmlAttr(tableAttrs, 'Schema'),
      table: xmlAttr(tableAttrs, 'Table'),
      columns,
    });
  }
  const warnings = [...xml.matchAll(/<Warnings\b([^>]*)>/g)]
    .map((match) => match[1].trim().replace(/\/$/, '').trim())
    .filter(Boolean)
    .slice(0, 20);
  return {
    dialect: 'mssql',
    format: 'summary',
    estimated_cost: estimatedCost,
    top_operations: operations,
    missing_indexes: missingIndexes.slice(0, 10),
    warnings,
  };
}

async function explainPlan(pool, sqlText, { timeout } = {}) {
  const configure = (request) => {
    if (Number.isFinite(timeout) && timeout > 0) request.timeout = timeout;
    return request;
  };
  try {
    await configure(pool.request()).batch('SET SHOWPLAN_XML ON');
    const result = await configure(pool.request()).batch(sqlText);
    const row = result.recordset?.[0];
    const xml = row ? Object.values(row)[0] : '';
    if (typeof xml !== 'string' || xml.trim() === '') {
      throw new AppError('SHOWPLAN_XML returned no plan.', { code: 'EXPLAIN_FAILED' });
    }
    return {
      dialect: 'mssql',
      format: 'raw',
      plan_xml: xml,
      plan_bytes: Buffer.byteLength(xml, 'utf8'),
    };
  } finally {
    try {
      await configure(pool.request()).batch('SET SHOWPLAN_XML OFF');
    } catch {
      // The plan pool is closed after this call, so the session state cannot be reused.
    }
  }
}

function mapExplainResult(raw, { format } = {}) {
  if (format === 'raw') return raw;
  return parseShowPlanSummary(raw.plan_xml);
}

// SQL Server has two namespace levels, so `database` and `schema` are different things and both
// are used. A database on its own still needs a schema to read from, and the default is the one
// SQL Server itself uses.
function resolveScope(connection, { database, schema } = {}) {
  return {
    database: database || connection.database,
    schema: schema || DEFAULT_SCHEMA,
  };
}

function defaultSchema() {
  return DEFAULT_SCHEMA;
}

export function createMssqlDialect({ driver = sql } = {}) {
  return {
    name: 'mssql',
    config: MSSQL_CONFIG,
    serverDatabase: 'master',
    quoteIdentifier,
    assertReadOnly: assertReadOnlyQuery,
    classifyQueryError,
    extractTableReferences: extractReferences,
    buildPoolConfig,
    createPool: (poolConfig) => new driver.ConnectionPool(poolConfig),
    createPlanPool: (connection, database) => {
      const config = buildPoolConfig(connection, database);
      return new driver.ConnectionPool({ ...config, pool: { ...config.pool, max: 1, min: 0 } });
    },
    poolUsable: (pool) => Boolean(pool?.connected),
    ready: (pool) => pool.connect(),
    closePool: (pool) => pool.close(),
    runQuery,
    runPlan,
    runPlanSets,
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
