import { AppError, errorMessage } from './errors.js';
import { DIALECTS } from './dialects/index.js';
import { assertReadOnlyQuery, columnDescriptors } from './dialects/mssql.js';
import {
  RECOVERY_MAX_SIMILAR_OBJECTS,
  formatColumnRecovery,
  formatPatternMatches,
  formatSimilarObjects,
  rankSimilarNames,
} from './error-recovery.js';

export { assertReadOnlyQuery };

const RECOVERY_LOOKUP_TIMEOUT_MS = 2000;
const RECOVERY_OBJECT_LIMIT = 1000;
const RECOVERY_TABLE_COLUMN_LIMIT = 100;
const RECOVERY_PATTERN_LIMIT = 20;
const RECOVERY_MAX_TABLES = 3;

// The cap must measure what the tool actually ships, not an inner slice. `toolResult` serialises the
// whole result with JSON.stringify(value, null, 2), so the pretty-printed envelope is what counts.
function resultBytes(value) {
  return Buffer.byteLength(JSON.stringify(value, null, 2), 'utf8');
}

// A write result is dialect-neutral by the time it reaches here: the dialect has already named the
// driver's fields affected_rows/insert_id/info. `info` is dropped when empty so a DDL result stays
// as small as the read envelope it replaces.
function writeFields(write) {
  if (!write) return {};
  return {
    affected_rows: write.affected_rows,
    insert_id: write.insert_id,
    ...(write.info ? { info: write.info } : {}),
  };
}

/**
 * Caps a result to `rowLimit` rows and `maxBytes` of serialized output.
 *
 * Trailing rows are dropped because a multi-megabyte recordset over stdio stalls the client. The
 * serialized size only grows as rows are added, so the largest fitting prefix is found by binary
 * search rather than by reserialising once per dropped row.
 */
function clampResult({ columns, rows, totalRows, rowLimit, maxBytes, write }) {
  const kept = rows.slice(0, rowLimit).map((row) =>
    Array.isArray(row) ? row.slice(0, columns.length) : columns.map(({ name }) => row[name]),
  );
  const capped = Number.isFinite(maxBytes) && maxBytes > 0;
  if (capped) {
    const envelope = (count) => ({
      columns,
      row_count: count,
      rows: kept.slice(0, count),
      truncated: totalRows > count || count < kept.length,
      ...writeFields(write),
    });
    let low = 0;
    let high = kept.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (resultBytes(envelope(middle)) <= maxBytes) low = middle;
      else high = middle - 1;
    }
    kept.length = low;
  }
  return {
    columns,
    row_count: kept.length,
    rows: kept,
    truncated: totalRows > kept.length,
    ...writeFields(write),
  };
}

export function normalizeResult(result, rowLimit, totalRows = result.recordset.length, options = {}) {
  return clampResult({
    columns: columnDescriptors(result.columns),
    rows: result.recordset,
    totalRows,
    rowLimit,
    maxBytes: options.maxBytes,
  });
}

function queryErrorHint(message) {
  if (/Invalid column name|Unknown column|\bcolumn .+? does not exist\b/i.test(message)) {
    return 'Use describe_table or search_columns to verify the column name for this connection and database.';
  }
  if (/Invalid object name|doesn't exist|Unknown table|relation ".*" does not exist/i.test(message)) {
    return 'Use list_tables or get_schema_summary to verify the table or view name for this connection and database.';
  }
  return null;
}

export class DatabaseManager {
  constructor(config, { dialects = DIALECTS } = {}) {
    this.connections = new Map(config.connections.map((connection) => [connection.name, connection]));
    this.dialects = dialects;
    this.pools = new Map();
  }

  listConnections() {
    return [...this.connections.values()].map((connection) => ({
      name: connection.name,
      db_type: connection.db_type,
      database: connection.database,
      read_only: connection.read_only,
    }));
  }

  getConnection(name) {
    const connection = this.connections.get(name);
    if (connection) return connection;
    const available = [...this.connections.keys()];
    const suffix = `Available connections: ${available.join(', ')}.`;
    const caseMatch = available.find(
      (candidate) => candidate.toLowerCase() === String(name).toLowerCase(),
    );
    if (caseMatch) {
      throw new AppError(
        `Unknown database connection "${name}". Connection names are case-sensitive; did you mean "${caseMatch}"? ${suffix}`,
        { code: 'CONNECTION_NOT_FOUND' },
      );
    }
    const databaseMatch = [...this.connections.values()].some(
      (candidate) => typeof candidate.database === 'string'
        && candidate.database.toLowerCase() === String(name).toLowerCase(),
    );
    if (databaseMatch) {
      throw new AppError(
        `Unknown database connection "${name}". "${name}" is a configured database name, not a connection name. ${suffix}`,
        { code: 'CONNECTION_NOT_FOUND' },
      );
    }
    throw new AppError(`Unknown database connection "${name}". ${suffix}`, {
      code: 'CONNECTION_NOT_FOUND',
    });
  }

  defaultDatabase(name) {
    return this.getConnection(name).database;
  }

  defaultSchema(name) {
    const connection = this.getConnection(name);
    return this.#dialectFor(connection).defaultSchema(connection);
  }

  #dialectFor(connection) {
    const dialect = this.dialects[connection.db_type];
    if (!dialect) {
      throw new AppError(
        `Connection "${connection.name}" has unsupported db_type "${connection.db_type}".`,
        { code: 'CONFIG_INVALID' },
      );
    }
    return dialect;
  }

  async #poolFor(connection, database) {
    const dialect = this.#dialectFor(connection);
    const key = `${connection.name}:${database || connection.database}`;
    const existing = this.pools.get(key);
    if (existing && dialect.poolUsable(existing.pool)) return existing.pool;

    const pool = dialect.createPool(dialect.buildPoolConfig(connection, database));
    try {
      await dialect.ready(pool);
    } catch (error) {
      throw new AppError(
        `Could not connect to database connection "${connection.name}"${database ? ` using database "${database}"` : ''}: ${error.message}`,
        { code: 'DATABASE_CONNECTION_FAILED', cause: error },
      );
    }
    this.pools.set(key, { pool, dialect });
    return pool;
  }

  async listConnectionDetails() {
    const details = [];
    for (const connection of this.connections.values()) {
      const base = {
        name: connection.name,
        db_type: connection.db_type,
        database: connection.database,
        read_only: connection.read_only,
      };
      try {
        const { databases } = await this.listDatabases(connection.name);
        details.push({ ...base, available_databases: databases });
      } catch (error) {
        details.push({ ...base, available_databases: [], error: errorMessage(error) });
      }
    }
    return details;
  }

  async listDatabases(name) {
    const connection = this.getConnection(name);
    const dialect = this.#dialectFor(connection);
    const pool = await this.#poolFor(connection, dialect.serverDatabase);
    return { current: this.defaultDatabase(name), databases: await dialect.listDatabases(pool) };
  }

  async listObjects({ connection: connectionName, database, schema, includeMetadata = false }) {
    const connection = this.getConnection(connectionName);
    const dialect = this.#dialectFor(connection);
    const scope = dialect.resolveScope(connection, { database, schema });
    const pool = await this.#poolFor(connection, scope.database);
    const rows = await dialect.runPlan(pool, dialect.objectsPlan(scope, { includeMetadata }));
    return {
      schema: scope.schema,
      objects: rows.map((row) => ({
        schema_name: row.schema_name,
        object_name: row.object_name,
        object_type: row.object_type,
        ...(includeMetadata
          ? {
            row_estimate: row.row_estimate == null ? null : Number(row.row_estimate),
            comment: row.comment ?? null,
          }
          : {}),
      })),
    };
  }

  async summarizeSchema({ connection: connectionName, database, schema }) {
    const connection = this.getConnection(connectionName);
    const dialect = this.#dialectFor(connection);
    const scope = dialect.resolveScope(connection, { database, schema });
    const pool = await this.#poolFor(connection, scope.database);
    const rows = await dialect.runPlan(pool, dialect.summaryPlan(scope));
    return { schema: scope.schema, rows };
  }

  async describeTableDetails({ connection: connectionName, database, schema, table }) {
    const connection = this.getConnection(connectionName);
    const dialect = this.#dialectFor(connection);
    const scope = dialect.resolveScope(connection, { database, schema });
    const pool = await this.#poolFor(connection, scope.database);
    const details = await dialect.describeTableMetadata(pool, scope, table);
    return { schema: scope.schema, ...details };
  }

  async describeCatalog({ connection: connectionName, database, schema, table, pattern, tables }) {
    const connection = this.getConnection(connectionName);
    const dialect = this.#dialectFor(connection);
    const scope = dialect.resolveScope(connection, { database, schema });
    const pool = await this.#poolFor(connection, scope.database);
    const rows = await dialect.runPlan(pool, dialect.catalogPlan(scope, { table, pattern, tables }));
    return { schema: scope.schema, rows: dialect.mapCatalogRows(rows) };
  }

  async explainQuery(connectionName, sqlText, { database, format = 'summary' } = {}) {
    if (typeof sqlText !== 'string' || sqlText.trim() === '') {
      throw new AppError('SQL query must be a non-empty string.', { code: 'INVALID_QUERY' });
    }
    const connection = this.getConnection(connectionName);
    const dialect = this.#dialectFor(connection);
    // explain_query is always read-only, even on a writable connection.
    dialect.assertReadOnly(sqlText);
    const dedicated = typeof dialect.createPlanPool === 'function';
    let pool;
    try {
      if (dedicated) {
        pool = dialect.createPlanPool(connection, database);
        await dialect.ready(pool);
      } else {
        pool = await this.#poolFor(connection, database);
      }
      const raw = await dialect.explainPlan(pool, sqlText, {
        format,
        timeout: connection.query_timeout_ms,
        maxBytes: connection.max_result_bytes,
      });
      return dialect.mapExplainResult(raw, { format });
    } catch (error) {
      const base = String(error.message || error).replace(/\.$/, '');
      const permission = /SHOWPLAN permission denied/i.test(base)
        ? ' Grant SHOWPLAN on the database to this login, or use a login with SHOWPLAN permission.'
        : '';
      throw new AppError(`Could not explain query: ${base}.${permission}`, {
        code: 'EXPLAIN_FAILED',
        cause: error,
      });
    } finally {
      if (dedicated && pool) await dialect.closePool(pool).catch(() => {});
    }
  }

  async previewTable({ connection: connectionName, database, schema, table, limit }) {
    const connection = this.getConnection(connectionName);
    const dialect = this.#dialectFor(connection);
    const scope = dialect.resolveScope(connection, { database, schema });
    const plan = dialect.previewPlan({ ...scope, table }, limit);
    return {
      schema: scope.schema,
      result: await this.query(connectionName, plan.sql, { database: scope.database, rowLimit: limit }),
    };
  }

  async #recoverQueryError({ pool, connection, dialect, scope, sqlText, error }) {
    if (typeof dialect.classifyQueryError !== 'function') return null;
    const classified = dialect.classifyQueryError(error.message, sqlText);
    if (!classified) return null;
    try {
      const timeout = Number.isFinite(connection.query_timeout_ms)
        ? Math.min(connection.query_timeout_ms, RECOVERY_LOOKUP_TIMEOUT_MS)
        : RECOVERY_LOOKUP_TIMEOUT_MS;
      if (classified.kind === 'invalid_object') {
        return await this.#recoverInvalidObject({ pool, dialect, scope, classified, timeout });
      }
      if (classified.kind === 'invalid_column') {
        return await this.#recoverInvalidColumn({ pool, dialect, scope, classified, timeout });
      }
    } catch {
      // Recovery is best effort; the original query error is the one the caller must see.
    }
    return null;
  }

  async #recoverInvalidObject({ pool, dialect, scope, classified, timeout }) {
    const schema = classified.schema || scope.schema;
    const plan = dialect.objectsPlan({ ...scope, schema }, { limit: RECOVERY_OBJECT_LIMIT });
    const rows = await dialect.runPlan(pool, plan, { timeout });
    const names = rows.map((row) => row.object_name);
    const ranked = rankSimilarNames(classified.table || classified.missing, names, names.length);
    return formatSimilarObjects(schema, ranked);
  }

  async #recoverInvalidColumn({ pool, dialect, scope, classified, timeout }) {
    const groups = [];
    for (const ref of (classified.tables ?? []).slice(0, RECOVERY_MAX_TABLES)) {
      const schema = ref.schema || scope.schema;
      const plan = dialect.catalogPlan(
        { ...scope, schema },
        { table: ref.table, limit: RECOVERY_TABLE_COLUMN_LIMIT },
      );
      const rows = await dialect.runPlan(pool, plan, { timeout });
      const columns = rows.map((row) => row.column_name).filter(Boolean);
      if (columns.length === 0) continue;
      const objectName = rows.find((row) => row.object_name)?.object_name || ref.table;
      groups.push({ schema, table: objectName, columns });
    }
    if (groups.length > 0) {
      const suffix = formatColumnRecovery(groups, classified.missing);
      if (suffix) return suffix;
    }
    const plan = dialect.catalogPlan(scope, { pattern: classified.missing, limit: RECOVERY_PATTERN_LIMIT });
    const rows = await dialect.runPlan(pool, plan, { timeout });
    const matches = rows
      .filter((row) => row.column_name && row.object_name)
      .map((row) => ({ table: row.object_name, column: row.column_name }));
    return formatPatternMatches(classified.missing, matches);
  }

  async query(connectionName, sqlText, { database, rowLimit } = {}) {
    if (typeof sqlText !== 'string' || sqlText.trim() === '') {
      throw new AppError('SQL query must be a non-empty string.', { code: 'INVALID_QUERY' });
    }
    const connection = this.getConnection(connectionName);
    const dialect = this.#dialectFor(connection);
    if (connection.read_only) dialect.assertReadOnly(sqlText);
    const limit = Number.isInteger(rowLimit) && rowLimit > 0
      ? Math.min(rowLimit, connection.max_row_limit)
      : connection.max_row_limit;
    const pool = await this.#poolFor(connection, database);
    let result;
    try {
      // The dialect streams and stops storing rows at the cap, so the limit has to reach it.
      result = await dialect.runQuery(pool, sqlText, {
        timeout: connection.query_timeout_ms,
        rowLimit: limit,
      });
    } catch (error) {
      const recovery = await this.#recoverQueryError({
        pool,
        connection,
        dialect,
        scope: dialect.resolveScope(connection, { database }),
        sqlText,
        error,
      });
      const hint = recovery || queryErrorHint(error.message);
      throw new AppError(
        `SQL query failed: ${error.message}${hint ? ` ${hint}` : ''}`,
        { code: 'QUERY_FAILED', cause: error },
      );
    }
    return clampResult({
      columns: result.columns,
      rows: result.rows,
      totalRows: result.totalRows,
      rowLimit: limit,
      maxBytes: connection.max_result_bytes,
      write: result.write,
    });
  }

  async close() {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.allSettled(pools.map(({ pool, dialect }) => dialect.closePool(pool)));
  }
}
