// postgres-doctor.mjs — the preconditions a PostgreSQL drive is allowed to assume.
//
// What this proves, and where:
//   1. the connection is configured as PostgreSQL and read-only ... config.json, resolved
//   2. the login itself has no write or create privilege ......... a direct pg connection
//   3. the read-only guard refuses every write form .............. the guard, in process
//   4. none of those statements reaches the driver ............... a counting dialect, in process
//   5. a readable target exists and the direct read works ........ a direct pg connection
//   6. the state to compare against later is captured ............. bounded fingerprint and count
//
// Usage:
//   node .agents/skills/verify-sql-mcp/scripts/postgres-doctor.mjs [--run <dir>]

import { DatabaseManager } from '../../../../src/database.js';
import { createPostgresDialect } from '../../../../src/dialects/postgres.js';
import {
  CONFIG_PATH,
  POSTGRES_EXPECTED_LOGIN,
  POSTGRES_SCHEMA,
  POSTGRES_TABLE,
  configHash,
  createReport,
  createRunDir,
  discoverPostgresReadTarget,
  makeRedactor,
  parseArgs,
  postgresCatalogColumns,
  postgresDirectQuery,
  postgresFingerprint,
  postgresObjectCount,
  postgresWriteProbes,
  printChecks,
  resolvePostgresConnection,
  resolveRunDir,
  withPostgresDirect,
  writeJson,
} from './postgres-lib.mjs';

/**
 * A dialect that counts what reaches the driver, so "the guard refused it" can be separated from
 * "the driver happened to refuse it too".
 */
function countingDialect() {
  const real = createPostgresDialect();
  const state = { statements: [] };
  return {
    state,
    dialect: {
      ...real,
      createPool: () => ({
        query: async (input) => {
          state.statements.push(typeof input === 'string' ? input : input.text);
          return { rows: [], fields: [] };
        },
        end: async () => {},
      }),
      ready: async () => {},
      runQuery: async (_pool, sqlText) => {
        state.statements.push(sqlText);
        return { columns: [], rows: [], totalRows: 0 };
      },
      runPlan: async (_pool, plan) => {
        state.statements.push(plan?.sql);
        return [];
      },
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let connection;
  try {
    connection = resolvePostgresConnection();
  } catch (error) {
    process.stdout.write(`BLOCKED  config.connection ${error.message}\n`);
    process.stdout.write(
      '\nBLOCKED: no read-only PostgreSQL connection to verify. Add one to config.json, or set ' +
        'SQL_MCP_VERIFY_POSTGRES_CONNECTION to the name of an existing PostgreSQL connection.\n',
    );
    process.exitCode = 2;
    return;
  }
  if (connection.read_only !== true) {
    process.stdout.write('BLOCKED  config.read-only PostgreSQL verification requires read_only: true.\n');
    process.exitCode = 2;
    return;
  }

  const runDir = args.run ? resolveRunDir(args.run) : createRunDir();
  const redact = makeRedactor([connection.password]);
  const report = createReport();

  report.note('config.path', CONFIG_PATH);
  report.note('config.sha256', configHash());
  report.note('config.credentials', {
    username_env: connection.raw.username_env ?? null,
    password_env: connection.raw.password_env ?? null,
  });
  report.check('config.connection', connection.raw.db_type === 'postgres' && connection.read_only === true, {
    name: connection.name,
    db_type: connection.raw.db_type,
    host: connection.host,
    port: connection.port,
    database: connection.database,
    read_only: connection.read_only,
  });

  let direct;
  try {
    direct = await withPostgresDirect(async ({ pool }) => {
      const identityResult = await pool.query(`
        SELECT
          version() AS version,
          current_database() AS current_database,
          current_user AS current_user,
          current_schema() AS current_schema;
      `);
      const identity = identityResult.rows[0] || {};
      const roleResult = await pool.query(`
        SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
        FROM pg_roles
        WHERE rolname = current_user;
      `);
      const role = roleResult.rows[0] || {};
      const databaseResult = await pool.query(`
        SELECT
          has_database_privilege(current_user, current_database(), 'CREATE') AS can_create,
          has_database_privilege(current_user, current_database(), 'TEMP') AS can_temp;
      `);
      const database = databaseResult.rows[0] || {};
      const schemaResult = await pool.query(`
        SELECT n.nspname AS schema_name
        FROM pg_namespace n
        WHERE n.nspname NOT LIKE 'pg_%'
          AND n.nspname <> 'information_schema'
          AND has_schema_privilege(current_user, n.oid, 'CREATE')
        ORDER BY n.nspname
        LIMIT 50;
      `);
      const writeResult = await pool.query(`
        SELECT
          n.nspname AS schema_name,
          c.relname AS object_name,
          c.relkind AS relkind,
          has_table_privilege(current_user, c.oid, 'INSERT') AS can_insert,
          has_table_privilege(current_user, c.oid, 'UPDATE') AS can_update,
          has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete,
          CASE
            WHEN c.relkind IN ('r', 'p', 'f')
            THEN has_table_privilege(current_user, c.oid, 'TRUNCATE')
            ELSE false
          END AS can_truncate,
          has_any_column_privilege(current_user, c.oid, 'INSERT') AS can_insert_column,
          has_any_column_privilege(current_user, c.oid, 'UPDATE') AS can_update_column
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg_toast%'
          AND n.nspname NOT LIKE 'pg_temp%'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (
            has_table_privilege(current_user, c.oid, 'INSERT')
            OR has_table_privilege(current_user, c.oid, 'UPDATE')
            OR has_table_privilege(current_user, c.oid, 'DELETE')
            OR (c.relkind IN ('r', 'p', 'f') AND has_table_privilege(current_user, c.oid, 'TRUNCATE'))
            OR has_any_column_privilege(current_user, c.oid, 'INSERT')
            OR has_any_column_privilege(current_user, c.oid, 'UPDATE')
          )
        ORDER BY n.nspname, c.relname
        LIMIT 50;
      `);
      const target = await discoverPostgresReadTarget(pool, {
        schema: POSTGRES_SCHEMA,
        table: POSTGRES_TABLE,
      });
      const columns = await postgresCatalogColumns(pool, target);
      const fingerprint = await postgresFingerprint(pool, target);
      const objectCount = await postgresObjectCount(pool, target.schema);
      const read = await postgresDirectQuery(pool, target.read_sql);
      return {
        identity,
        role,
        database,
        schemasWithCreate: schemaResult.rows.map((row) => row.schema_name),
        tablesWithWrite: writeResult.rows.map((row) => ({
          schema: row.schema_name,
          table: row.object_name,
          insert: Boolean(row.can_insert || row.can_insert_column),
          update: Boolean(row.can_update || row.can_update_column),
          delete: Boolean(row.can_delete),
          truncate: Boolean(row.can_truncate),
        })),
        target,
        columns,
        fingerprint,
        objectCount,
        read,
      };
    });
  } catch (error) {
    report.check('direct.connected', false, { error: error.message });
    const proof = {
      readOnly: false,
      verdict: 'blocked',
      configPath: CONFIG_PATH,
      configHash: configHash(),
      connection: {
        name: connection.name,
        db_type: connection.raw.db_type,
        host: connection.host,
        port: connection.port,
        database: connection.database,
        username: connection.username,
        read_only: connection.read_only,
      },
      checks: report.checks,
    };
    writeJson(runDir, 'postgres-doctor.json', JSON.parse(redact(JSON.stringify(proof))));
    printChecks(report);
    process.stdout.write(`\nverdict: blocked\nreadOnly: false\nrun: ${runDir}\n`);
    process.exitCode = 2;
    return;
  }

  report.check('direct.connected', true, {
    version: direct.identity.version,
    current_database: direct.identity.current_database,
    current_user: direct.identity.current_user,
    current_schema: direct.identity.current_schema,
  });
  report.check(
    'direct.database-matches-config',
    direct.identity.current_database === connection.database,
    { expected: connection.database, actual: direct.identity.current_database },
  );
  if (POSTGRES_EXPECTED_LOGIN) {
    report.check(
      'direct.login-matches-expected',
      direct.identity.current_user === POSTGRES_EXPECTED_LOGIN,
      { expected: POSTGRES_EXPECTED_LOGIN, actual: direct.identity.current_user },
    );
  } else {
    report.note('direct.login-recorded', {
      login: direct.identity.current_user,
      note: 'Set SQL_MCP_VERIFY_POSTGRES_LOGIN to require a specific login.',
    });
  }

  for (const flag of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls']) {
    report.check(`role.${flag}-denied`, direct.role[flag] !== true, {
      login: direct.identity.current_user,
      value: direct.role[flag],
    });
  }
  report.check('database.create-denied', direct.database.can_create !== true, {
    database: direct.identity.current_database,
    can_create: direct.database.can_create,
  });
  report.note('database.temp-privilege', {
    database: direct.identity.current_database,
    can_temp: Boolean(direct.database.can_temp),
    note: 'TEMP allows session-local temporary tables and is not a persistent write; recorded only.',
  });
  report.check('schema.create-denied', direct.schemasWithCreate.length === 0, {
    schemasWithCreate: direct.schemasWithCreate,
  });
  report.check('tables.write-denied', direct.tablesWithWrite.length === 0, {
    tablesWithWrite: direct.tablesWithWrite,
  });

  report.check('target.discovered', Boolean(direct.target?.schema && direct.target?.table), {
    schema: direct.target.schema,
    table: direct.target.table,
    object_type: direct.target.object_type,
    column_count: direct.target.columns.length,
    read_columns: direct.target.read_columns,
    read_sql: direct.target.read_sql,
  });
  report.note('target.columns', {
    schema: direct.target.schema,
    table: direct.target.table,
    columns: direct.columns,
  });

  // Guard checks, statement by statement.
  const dialect = createPostgresDialect();
  const probes = postgresWriteProbes(direct.target);
  for (const probe of probes) {
    let outcome = 'allowed';
    try {
      dialect.assertReadOnly(probe.sql);
    } catch (error) {
      outcome = error.code ?? 'rejected';
    }
    report.check(`guard.${probe.id}`, outcome === 'READ_ONLY_VIOLATION', {
      sql: probe.sql,
      outcome,
    });
  }

  // Nothing above may reach the driver, and a read must, so the counter is meaningful.
  const counting = countingDialect();
  const manager = new DatabaseManager(
    {
      connections: [{
        name: connection.name,
        db_type: 'postgres',
        host: connection.host,
        port: connection.port,
        database: connection.database,
        username: connection.username,
        password: connection.password,
        read_only: true,
        max_row_limit: connection.max_row_limit ?? 500,
        max_result_bytes: 262_144,
        query_timeout_ms: connection.query_timeout_ms ?? 60_000,
        connection_timeout_ms: 10_000,
        options: connection.options,
      }],
    },
    { dialects: { postgres: counting.dialect } },
  );
  const reachedDriver = [];
  for (const probe of probes) {
    try {
      await manager.query(connection.name, probe.sql);
      reachedDriver.push(probe.id);
    } catch (error) {
      if (error.code !== 'READ_ONLY_VIOLATION') reachedDriver.push(`${probe.id}:${error.code}`);
    }
  }
  report.check('guard.probes-never-reach-the-driver', counting.state.statements.length === 0, {
    statementsReachingDriver: counting.state.statements.length,
    probesThatSlipped: reachedDriver,
  });
  await manager.query(connection.name, 'SELECT 1 AS one');
  report.check('guard.a-read-does-reach-the-driver', counting.state.statements.length === 1, {
    statementsReachingDriver: counting.state.statements.length,
  });
  await manager.close();

  report.check('direct.read-shape', direct.read.columns.length > 0, {
    columns: direct.read.columns.map((column) => column.name),
    row_count: direct.read.row_count,
  });
  report.note('direct.read-rows', {
    sql: direct.target.read_sql,
    row_count: direct.read.row_count,
    columns: direct.read.columns.map((column) => column.name),
  });
  report.note('direct.fingerprint', direct.fingerprint);
  report.note('direct.object-count', { schema: direct.target.schema, objects: direct.objectCount });
  report.note('direct.fingerprint-sql', {
    sql: `SELECT * FROM ${direct.target.schema}.${direct.target.table} LIMIT ${direct.fingerprint.sample_limit}`,
  });

  const readOnly = report.failed.length === 0;
  const proof = {
    readOnly,
    verdict: report.verdict,
    configPath: CONFIG_PATH,
    configHash: configHash(),
    connection: {
      name: connection.name,
      db_type: connection.raw.db_type,
      host: connection.host,
      port: connection.port,
      database: connection.database,
      username: connection.username,
      read_only: connection.read_only,
    },
    server: {
      version: direct.identity.version,
      current_database: direct.identity.current_database,
      current_user: direct.identity.current_user,
      current_schema: direct.identity.current_schema,
    },
    target: {
      schema: direct.target.schema,
      table: direct.target.table,
      object_type: direct.target.object_type,
      columns: direct.target.columns,
      read_columns: direct.target.read_columns,
      read_sql: direct.target.read_sql,
      read_row_limit: direct.target.read_row_limit,
    },
    baseline: {
      fingerprint: direct.fingerprint,
      objectCount: direct.objectCount,
      read: {
        columns: direct.read.columns,
        rows: direct.read.rows,
      },
    },
    checks: report.checks,
  };
  writeJson(runDir, 'postgres-doctor.json', JSON.parse(redact(JSON.stringify(proof))));

  printChecks(report);
  process.stdout.write(
    `\nverdict: ${proof.verdict}\nreadOnly: ${proof.readOnly}\nrun: ${runDir}\n`,
  );
  process.exitCode = readOnly ? 0 : 2;
}

await main();
