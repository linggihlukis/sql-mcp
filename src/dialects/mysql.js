import mysql from 'mysql2/promise';
import { AppError } from '../errors.js';
import { createReadOnlyGuard, extractTableReferences, splitQualifiedName } from './syntax.js';

const IDENTIFIER_PART = /^[A-Za-z_][A-Za-z0-9_$]*$/;

export const MYSQL_CONFIG = Object.freeze({
  defaultPort: 3306,
  // Laragon's MySQL root and `eosys` accounts have no password, so an empty password is a real
  // configuration rather than a missing secret. A missing env var is still CONFIG_SECRET_MISSING.
  allowEmptyPassword: true,
  optionKeys: Object.freeze(['charset', 'timezone', 'ssl']),
  optionDefaults: Object.freeze({}),
});

const MYSQL_SYNTAX = Object.freeze({
  lineComments: Object.freeze(['#', '--']),
  // `SELECT 1--1` is arithmetic in MySQL; `--` only starts a comment when whitespace follows.
  lineCommentNeedsSpace: Object.freeze(['--']),
  blockComment: Object.freeze({ open: '/*', close: '*/' }),
  // `/*!50000 ... */` is executed, not ignored, so its body must stay in the token stream.
  executableComment: '/*!',
  identifierQuotes: Object.freeze([Object.freeze({ open: '`', close: '`' })]),
  stringQuotes: Object.freeze([
    Object.freeze({ quote: "'", doubled: true, backslash: true }),
    Object.freeze({ quote: '"', doubled: true, backslash: true }),
  ]),
  wordChars: /[A-Za-z0-9_$]/,
  wordStart: /[A-Za-z_]/,
  allowedFirstWords: Object.freeze(['SELECT', 'WITH', 'VALUES', 'TABLE', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC']),
  // INTO covers SELECT ... INTO OUTFILE, INTO DUMPFILE and INTO @var. `secure-file-priv=""` is a
  // common Laragon setting, so OUTFILE writes a file on the server and must be refused here.
  depthZeroBanned: Object.freeze(['INTO', 'OUTFILE', 'DUMPFILE']),
  withBanned: Object.freeze(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'CALL', 'LOAD']),
  firstWordBanned: Object.freeze({
    EXPLAIN: Object.freeze(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'CALL', 'LOAD']),
  }),
  bannedSequences: Object.freeze([
    Object.freeze(['FOR', 'UPDATE']),
    Object.freeze(['FOR', 'SHARE']),
    Object.freeze(['LOCK', 'IN', 'SHARE', 'MODE']),
    Object.freeze(['INTO', 'OUTFILE']),
    Object.freeze(['INTO', 'DUMPFILE']),
  ]),
});

export const assertReadOnlyQuery = createReadOnlyGuard(MYSQL_SYNTAX);

function extractReferences(sqlText) {
  return extractTableReferences(sqlText, MYSQL_SYNTAX);
}

export function classifyQueryError(message, sqlText) {
  if (typeof message !== 'string') return null;
  const unknownColumn = /Unknown column '([^']+)'/i.exec(message);
  if (unknownColumn) {
    return {
      kind: 'invalid_column',
      missing: unknownColumn[1],
      tables: extractReferences(sqlText),
    };
  }
  const missingTable = /Table '([^']+)' doesn't exist/i.exec(message)
    ?? /Unknown table '([^']+)'/i.exec(message);
  if (missingTable) {
    return {
      kind: 'invalid_object',
      missing: missingTable[1],
      ...splitQualifiedName(missingTable[1]),
    };
  }
  return null;
}

// mysql2 reports a numeric type id and no name. These are MySQL's own DATA_TYPE spellings; TEXT and
// ENUM/SET cannot be told apart from BLOB and STRING by id alone, so the broadest name wins.
export const TYPE_NAMES = Object.freeze({
  0: 'decimal',
  1: 'tinyint',
  2: 'smallint',
  3: 'int',
  4: 'float',
  5: 'double',
  6: 'null',
  7: 'timestamp',
  8: 'bigint',
  9: 'mediumint',
  10: 'date',
  11: 'time',
  12: 'datetime',
  13: 'year',
  14: 'date',
  15: 'varchar',
  16: 'bit',
  242: 'vector',
  245: 'json',
  246: 'decimal',
  247: 'enum',
  248: 'set',
  249: 'tinyblob',
  250: 'mediumblob',
  251: 'longblob',
  252: 'blob',
  253: 'varchar',
  254: 'char',
  255: 'geometry',
});

const NOT_NULL_FLAG = 1;

export function quoteIdentifier(identifier, field = 'identifier') {
  if (typeof identifier !== 'string' || !IDENTIFIER_PART.test(identifier)) {
    throw new AppError(`Invalid ${field} "${identifier}".`, { code: 'INVALID_IDENTIFIER' });
  }
  return `\`${identifier}\``;
}

function buildPoolConfig(connection, database) {
  return {
    host: connection.host,
    port: connection.port,
    user: connection.username,
    password: connection.password,
    database: database || connection.database,
    connectTimeout: connection.connection_timeout_ms,
    // Out-of-range BIGINT values arrive as exact strings instead of silently wrong numbers.
    supportBigNumbers: true,
    ...connection.options,
    // Not configurable: a second statement is exactly what the read-only guard exists to stop, and
    // leaving it to the driver would make the guard advisory rather than enforced.
    multipleStatements: false,
  };
}

function columnType(field) {
  return TYPE_NAMES[field?.columnType ?? field?.type] ?? String(field?.columnType ?? 'unknown');
}

function columnDescriptors(fields) {
  return (fields ?? []).map((field, index) => ({
    name: field?.name || `column_${index + 1}`,
    data_type: columnType(field),
    default_value: null,
    is_nullable: field ? (field.flags & NOT_NULL_FLAG) === 0 : null,
    is_primary_key: false,
    is_foreign_key: false,
  }));
}

// mysql2 answers in one of three shapes, and the tools must see one shape for a read and one for a
// write:
//   row array + field array         -> a result set
//   ResultSetHeader + no fields     -> a write (DML/DDL) or any statement with no result set
//   array of sets + array of fields -> several result sets, which only CALL produces
// The dialect owns that translation; src/tools/ never learns a driver shape.
function isResultSetHeader(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof value.affectedRows === 'number'
    && typeof value.fieldCount === 'number';
}

function writeMetadata(header) {
  return {
    affected_rows: header.affectedRows,
    insert_id: header.insertId,
    info: typeof header.info === 'string' ? header.info : '',
  };
}

function readResult(rows, fields) {
  return { columns: columnDescriptors(fields), rows, totalRows: rows.length };
}

function writeResult(header) {
  return { columns: [], rows: [], totalRows: 0, write: writeMetadata(header) };
}

function isMultiResultSet(rows, fields) {
  return Array.isArray(rows)
    && (rows.some(isResultSetHeader)
      || (Array.isArray(fields) && fields.some((entry) => Array.isArray(entry))));
}

// A stored procedure returns one entry per result set: a row array for a SELECT, a header for a
// statement with no rows. The last set that carries rows is the answer, and the last header, which
// CALL appends, supplies the affected-row count. Returning every set would add a second result
// contract to every tool, and returning the literal last entry would discard the rows whenever the
// procedure ends with its status packet.
function multiResult(rows, fields) {
  let selected = null;
  let header = null;
  rows.forEach((entry, index) => {
    if (isResultSetHeader(entry)) {
      header = entry;
      return;
    }
    if (Array.isArray(entry)) {
      selected = { rows: entry, fields: Array.isArray(fields?.[index]) ? fields[index] : [] };
    }
  });
  if (selected) {
    return {
      ...readResult(selected.rows, selected.fields),
      ...(header ? { write: writeMetadata(header) } : {}),
    };
  }
  return header ? writeResult(header) : readResult([], []);
}

async function runQuery(pool, sqlText, { timeout } = {}) {
  const [rows, fields] = await pool.query({ sql: sqlText, rowsAsArray: true, timeout });
  if (isResultSetHeader(rows)) return writeResult(rows);
  if (isMultiResultSet(rows, fields)) return multiResult(rows, fields);
  return readResult(Array.isArray(rows) ? rows : [], fields);
}

async function runPlan(pool, { sql: text, values = [] } = {}, { timeout } = {}) {
  const [rows] = await pool.query({ sql: text, values, timeout });
  return Array.isArray(rows) ? rows : [];
}

async function listDatabases(pool) {
  const [rows] = await pool.query({
    sql: 'SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME',
  });
  return rows.map((row) => row.name);
}

// Object names only. The column join returns one row per column (129 on `eosys`) to produce 18
// objects, which is the same cost mistake list_tables was fixed for on SQL Server.
function objectsPlan(scope, { includeMetadata = false, limit } = {}) {
  const bounded = Number.isInteger(limit) && limit > 0;
  const limitClause = bounded ? 'LIMIT ?' : '';
  const values = [scope.schema];
  if (bounded) values.push(limit);
  const baseSql = (extraColumns) => `
      SELECT
        t.TABLE_SCHEMA AS schema_name,
        t.TABLE_NAME AS object_name,
        CASE WHEN t.TABLE_TYPE = 'VIEW' THEN 'VIEW' ELSE 'USER_TABLE' END AS object_type${extraColumns}
      FROM information_schema.TABLES t
      WHERE t.TABLE_SCHEMA = ?
        AND t.TABLE_TYPE IN ('BASE TABLE', 'VIEW')
      ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME${limitClause ? ` ${limitClause}` : ''};
    `;
  if (!includeMetadata) return { sql: baseSql(''), values };
  return {
    sql: baseSql(',\n        t.TABLE_ROWS AS row_estimate,\n        t.TABLE_COMMENT AS comment'),
    values,
  };
}

// One row per object. get_schema_summary used to read the full column catalog and group it in JS,
// which sent one row per column to produce one entry per object.
function summaryPlan(scope) {
  return {
    sql: `
      SELECT
        t.TABLE_SCHEMA AS schema_name,
        t.TABLE_NAME AS object_name,
        CASE WHEN t.TABLE_TYPE = 'VIEW' THEN 'VIEW' ELSE 'USER_TABLE' END AS object_type,
        COUNT(c.COLUMN_NAME) AS column_count
      FROM information_schema.TABLES t
      LEFT JOIN information_schema.COLUMNS c
        ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
      WHERE t.TABLE_SCHEMA = ?
        AND t.TABLE_TYPE IN ('BASE TABLE', 'VIEW')
      GROUP BY t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE
      ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME;
    `,
    values: [scope.schema],
  };
}

function catalogPlan(scope, { table, pattern, tables, limit } = {}) {
  const bounded = Number.isInteger(limit) && limit > 0;
  const limitClause = bounded ? 'LIMIT ?' : '';
  const values = [scope.schema];
  const tableClause = table ? 'AND c.TABLE_NAME = ?' : '';
  if (table) values.push(table);
  const patternClause = pattern ? 'AND c.COLUMN_NAME LIKE ?' : '';
  if (pattern) values.push(`%${pattern}%`);
  const tableFilterClause = tables?.length
    ? `AND c.TABLE_NAME IN (${tables.map(() => '?').join(', ')})`
    : '';
  tables?.forEach((name) => values.push(name));
  if (bounded) values.push(limit);
  return {
    // KEY_COLUMN_USAGE holds one row per (constraint, column), so a column in two foreign keys
    // would otherwise combine the schema of one with the table and column of another.
    sql: `
      SELECT
        c.TABLE_SCHEMA AS schema_name,
        c.TABLE_NAME AS object_name,
        CASE WHEN t.TABLE_TYPE = 'VIEW' THEN 'VIEW' ELSE 'USER_TABLE' END AS object_type,
        c.COLUMN_NAME AS column_name,
        c.DATA_TYPE AS data_type,
        c.CHARACTER_MAXIMUM_LENGTH AS max_length,
        c.IS_NULLABLE AS is_nullable,
        c.COLUMN_DEFAULT AS default_definition,
        c.COLUMN_KEY = 'PRI' AS is_primary_key,
        k.referenced_schema_name IS NOT NULL AS is_foreign_key,
        k.referenced_schema_name,
        k.referenced_object_name,
        k.referenced_column_name
      FROM information_schema.COLUMNS c
      JOIN information_schema.TABLES t
        ON t.TABLE_SCHEMA = c.TABLE_SCHEMA
       AND t.TABLE_NAME = c.TABLE_NAME
       AND t.TABLE_TYPE IN ('BASE TABLE', 'VIEW')
      LEFT JOIN (
        SELECT
          TABLE_SCHEMA,
          TABLE_NAME,
          COLUMN_NAME,
          REFERENCED_TABLE_SCHEMA AS referenced_schema_name,
          REFERENCED_TABLE_NAME AS referenced_object_name,
          REFERENCED_COLUMN_NAME AS referenced_column_name,
          ROW_NUMBER() OVER (
            PARTITION BY TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME
            ORDER BY CONSTRAINT_NAME
          ) AS rn
        FROM information_schema.KEY_COLUMN_USAGE
        WHERE REFERENCED_TABLE_NAME IS NOT NULL
      ) k
        ON k.TABLE_SCHEMA = c.TABLE_SCHEMA
       AND k.TABLE_NAME = c.TABLE_NAME
       AND k.COLUMN_NAME = c.COLUMN_NAME
       AND k.rn = 1
      WHERE c.TABLE_SCHEMA = ?
        ${tableClause}
        ${patternClause}
        ${tableFilterClause}
      ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION${limitClause ? ` ${limitClause}` : ''};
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

// MySQL answers IS_NULLABLE as 'YES'/'NO' and the key flags as 1/0. The tools coerce with Boolean(),
// and Boolean('NO') is true, so the strings must become booleans here.
function mapCatalogRows(rows) {
  return rows.map((row) => ({
    schema_name: row.schema_name,
    object_name: row.object_name,
    object_type: row.object_type,
    column_name: row.column_name,
    data_type: row.data_type,
    max_length: row.max_length,
    is_nullable: row.is_nullable === 'YES' || row.is_nullable === 1 || row.is_nullable === true,
    default_definition: row.default_definition,
    is_primary_key: Boolean(row.is_primary_key),
    is_foreign_key: Boolean(row.is_foreign_key),
    referenced_schema_name: row.referenced_schema_name,
    referenced_object_name: row.referenced_object_name,
    referenced_column_name: row.referenced_column_name,
  }));
}

async function describeTableMetadata(pool, scope, table) {
  const columns = await runPlan(pool, {
    sql: `
      SELECT
        c.COLUMN_NAME AS column_name,
        c.DATA_TYPE AS data_type,
        c.CHARACTER_MAXIMUM_LENGTH AS max_length,
        c.IS_NULLABLE AS is_nullable,
        c.COLUMN_DEFAULT AS default_definition,
        c.COLUMN_KEY = 'PRI' AS is_primary_key,
        c.EXTRA AS extra,
        c.COLUMN_COMMENT AS comment
      FROM information_schema.COLUMNS c
      WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
      ORDER BY c.ORDINAL_POSITION;
    `,
    values: [scope.schema, table],
  });
  const indexRows = await runPlan(pool, {
    sql: `
      SELECT
        INDEX_NAME AS index_name,
        NON_UNIQUE AS non_unique,
        INDEX_TYPE AS index_type,
        COLUMN_NAME AS column_name,
        SEQ_IN_INDEX AS seq_in_index,
        COLLATION AS collation
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      ORDER BY INDEX_NAME, SEQ_IN_INDEX;
    `,
    values: [scope.schema, table],
  });
  const constraintRows = await runPlan(pool, {
    sql: `
      SELECT
        tc.CONSTRAINT_NAME AS constraint_name,
        tc.CONSTRAINT_TYPE AS constraint_type,
        kcu.COLUMN_NAME AS column_name,
        kcu.ORDINAL_POSITION AS ordinal_position,
        kcu.REFERENCED_TABLE_SCHEMA AS referenced_schema,
        kcu.REFERENCED_TABLE_NAME AS referenced_table,
        kcu.REFERENCED_COLUMN_NAME AS referenced_column
      FROM information_schema.TABLE_CONSTRAINTS tc
      LEFT JOIN information_schema.KEY_COLUMN_USAGE kcu
        ON kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
       AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
       AND kcu.TABLE_SCHEMA = tc.TABLE_SCHEMA
       AND kcu.TABLE_NAME = tc.TABLE_NAME
      WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ?
      ORDER BY tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION;
    `,
    values: [scope.schema, table],
  });
  let checkRows = [];
  try {
    checkRows = await runPlan(pool, {
      sql: `
        SELECT
          tc.CONSTRAINT_NAME AS constraint_name,
          cc.CHECK_CLAUSE AS definition
        FROM information_schema.TABLE_CONSTRAINTS tc
        JOIN information_schema.CHECK_CONSTRAINTS cc
          ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
         AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
        WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'
        ORDER BY tc.CONSTRAINT_NAME;
      `,
      values: [scope.schema, table],
    });
  } catch {
    // Older MySQL and MariaDB builds can lack CHECK_CONSTRAINTS; the rest of the metadata stands.
    checkRows = [];
  }
  const tableRows = await runPlan(pool, {
    sql: `
      SELECT
        TABLE_NAME AS table_name,
        TABLE_TYPE AS object_type,
        TABLE_ROWS AS row_estimate,
        TABLE_COMMENT AS comment
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?;
    `,
    values: [scope.schema, table],
  });
  const indexes = new Map();
  for (const row of indexRows) {
    const index = indexes.get(row.index_name) || {
      name: row.index_name,
      type: String(row.index_type || 'unknown').toLowerCase(),
      unique: Number(row.non_unique) === 0,
      primary_key: row.index_name === 'PRIMARY',
      key_columns: [],
      included_columns: [],
    };
    index.key_columns.push(row.column_name);
    indexes.set(row.index_name, index);
  }
  const constraints = [];
  const keyConstraints = new Map();
  const foreignKeys = new Map();
  for (const row of constraintRows) {
    const type = String(row.constraint_type || '').toLowerCase();
    if (type === 'foreign key') {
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
    } else if (type === 'primary key' || type === 'unique') {
      const constraint = keyConstraints.get(row.constraint_name) || {
        name: row.constraint_name,
        type: type === 'primary key' ? 'primary_key' : 'unique',
        columns: [],
      };
      if (row.column_name) constraint.columns.push(row.column_name);
      keyConstraints.set(row.constraint_name, constraint);
    }
  }
  constraints.push(...keyConstraints.values(), ...foreignKeys.values());
  for (const row of checkRows) {
    constraints.push({ name: row.constraint_name, type: 'check', definition: row.definition });
  }
  const tableRow = tableRows[0] ?? {};
  return {
    columns: columns.map((row) => {
      const extra = String(row.extra || '');
      return {
        name: row.column_name,
        nullable: row.is_nullable === 'YES',
        primary_key: Boolean(row.is_primary_key),
        type: String(row.data_type || 'unknown').toLowerCase(),
        ...(row.default_definition != null ? { default: row.default_definition } : {}),
        identity: /auto_increment/i.test(extra),
        computed: /generated/i.test(extra) || /virtual|stored/i.test(extra),
        ...(row.comment ? { comment: row.comment } : {}),
      };
    }),
    indexes: [...indexes.values()],
    constraints,
    row_estimate: tableRow.row_estimate == null ? null : Number(tableRow.row_estimate),
    comment: tableRow.comment || null,
  };
}

async function explainPlan(pool, sqlText, { format = 'summary', timeout } = {}) {
  const [rows] = await pool.query({ sql: `EXPLAIN ${sqlText}`, timeout });
  return {
    dialect: 'mysql',
    format: format === 'raw' ? 'raw' : 'summary',
    operations: Array.isArray(rows) ? rows : [],
  };
}

function mapExplainResult(raw) {
  return raw;
}

// A MySQL schema is a database: there is no second namespace level, so both arguments name the same
// thing. The catalog lives in the schema, so a schema that does not exist has no objects to list,
// and the caller hears that rather than a connection failure.
function resolveScope(connection, { database, schema } = {}) {
  const name = database || schema || connection.database;
  return { database: name, schema: name };
}

function defaultSchema(connection) {
  return connection.database;
}
export function createMysqlDialect({ driver = mysql } = {}) {
  return {
    name: 'mysql',
    config: MYSQL_CONFIG,
    serverDatabase: null,
    quoteIdentifier,
    assertReadOnly: assertReadOnlyQuery,
    classifyQueryError,
    extractTableReferences: extractReferences,
    buildPoolConfig,
    createPool: (poolConfig) => driver.createPool(poolConfig),
    // mysql2 replaces a dropped connection on the next query, so a pool never needs discarding.
    poolUsable: () => true,
    // The first statement proves the credentials, which is what the SQL Server pool gets from
    // connect() before any tool runs.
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
