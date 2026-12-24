import assert from 'node:assert/strict';
import pg from 'pg';
import test from 'node:test';
import { DatabaseManager } from '../src/database.js';
import {
  TYPE_NAMES,
  assertReadOnlyQuery,
  classifyQueryError,
  createPostgresDialect,
  quoteIdentifier,
} from '../src/dialects/postgres.js';
import { createDatabaseTools } from '../src/tools/database-tools.js';

function fakeDatabase({ query, readOnly = true, maxResultBytes = 262_144 } = {}) {
  const calls = [];
  class FakePool {
    constructor(config) {
      this.config = config;
      this.connected = true;
    }

    async query(input) {
      if (typeof input === 'string') {
        calls.push(['ready', input]);
        return { rows: [{ '?column?': 1 }], fields: [] };
      }
      calls.push({
        text: input.text,
        values: input.values,
        rowMode: input.rowMode,
        queryTimeout: input.query_timeout,
      });
      return query ? query(input, calls) : { rows: [], fields: [] };
    }

    async end() {
      calls.push(['end']);
    }
  }

  const database = new DatabaseManager(
    {
      connections: [{
        name: 'analytics',
        db_type: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        database: 'app',
        username: 'reader',
        password: 'secret',
        read_only: readOnly,
        max_row_limit: 500,
        max_result_bytes: maxResultBytes,
        query_timeout_ms: 1000,
        connection_timeout_ms: 1000,
        options: { application_name: 'sql-mcp' },
      }],
    },
    {
      dialects: {
        postgres: createPostgresDialect({
          driver: { Pool: FakePool },
        }),
      },
    },
  );
  database.calls = calls;
  return database;
}

test('postgres guard — hidden writes — rejects writes, locks, and multi-statement forms', () => {
  for (const sql of [
    'INSERT INTO t VALUES (1)',
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    'MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE',
    'TRUNCATE t',
    'CREATE TABLE t (id int)',
    'DROP TABLE t',
    "COPY t FROM '/tmp/x'",
    'CALL refresh_t()',
    'DO $$ BEGIN DELETE FROM t; END $$',
    'SELECT * INTO new_table FROM t',
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t FOR NO KEY UPDATE',
    'SELECT * FROM t FOR SHARE',
    'SELECT * FROM t FOR KEY SHARE',
    'SELECT abc/*comment*/INTO x FROM t',
    'SELECT * FROM t FOR/*comment*/UPDATE',
    'SELECT * FROM t FOR/*comment*/SHARE',
    'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
    'WITH c AS (SELECT 1) INSERT INTO t VALUES (1)',
    'WITH c AS (SELECT 1 FROM t FOR UPDATE) SELECT * FROM c',
    'EXPLAIN ANALYZE SELECT 1',
    'EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1',
    'EXPLAIN DELETE FROM t',
    'SELECT 1; DELETE FROM t',
    "SELECT $$'$$; DELETE FROM t",
    'SELECT a$b$; DELETE FROM t; $b$',
    "SELECT 'it\\'; DELETE FROM t",
    "SELECT E'it\\\\'; DELETE FROM t",
    'SELECT 1 /* comment */; DELETE FROM t',
  ]) {
    assert.throws(() => assertReadOnlyQuery(sql), /Read-only connections/, sql);
  }
});

test('postgres guard — read syntax — handles strings, dollar quotes, nested comments, and quotes', () => {
  for (const sql of [
    'SELECT 1 -- a line comment',
    'SELECT 1 /* a block comment */',
    'SELECT 1 /* outer /* inner */ still outer */',
    'SELECT $$DELETE FROM t; DROP TABLE x$$',
    'SELECT $tag$DELETE FROM t; DROP TABLE x$tag$',
    "SELECT 'it''s; DELETE FROM t'",
    "SELECT E'it\\'s; DELETE FROM t'",
    'SELECT "delete" FROM "public"."t"',
    'WITH c AS (SELECT 1) SELECT * FROM c',
    'EXPLAIN (FORMAT JSON) SELECT 1',
    'SHOW server_version',
    'TABLE public.t',
    'VALUES (1)',
  ]) {
    assert.doesNotThrow(() => assertReadOnlyQuery(sql), sql);
  }
});

test('postgres scope — database and schema are separate defaults', () => {
  const dialect = createPostgresDialect();
  const connection = { database: 'app' };
  assert.deepEqual(dialect.resolveScope(connection, {}), { database: 'app', schema: 'public' });
  assert.deepEqual(
    dialect.resolveScope(connection, { database: 'reporting', schema: 'sales' }),
    { database: 'reporting', schema: 'sales' },
  );
  assert.equal(dialect.defaultSchema(connection), 'public');
});

test('postgres identifier — quoting — quotes safely and rejects injection', () => {
  assert.equal(quoteIdentifier('users'), '"users"');
  assert.equal(quoteIdentifier('Order'), '"Order"');
  assert.throws(() => quoteIdentifier('users"; DROP TABLE users; --'), /Invalid identifier/);
});

test('postgres preview — open_table — quotes identifiers and rejects unsafe names', () => {
  const dialect = createPostgresDialect();
  assert.deepEqual(dialect.previewPlan({ schema: 'sales', table: 'Order' }, 25), {
    sql: 'SELECT * FROM "sales"."Order" LIMIT 25;',
    values: [],
  });
  assert.equal(
    dialect.previewPlan({ schema: 'public', table: 'users' }, 0).sql,
    'SELECT * FROM "public"."users" LIMIT 100;',
  );
  assert.throws(
    () => dialect.previewPlan({ schema: 'public', table: 'users; DROP TABLE users' }, 10),
    /Invalid table/,
  );
});

test('postgres config — pool options — maps timeouts, application name, and dialect options', () => {
  const dialect = createPostgresDialect();
  const config = dialect.buildPoolConfig({
    host: '127.0.0.1',
    port: 5432,
    database: 'app',
    username: 'reader',
    password: 'secret',
    connection_timeout_ms: 1500,
    query_timeout_ms: 2500,
    options: { ssl: true, application_name: 'custom' },
  }, 'reporting');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 5432);
  assert.equal(config.database, 'reporting');
  assert.equal(config.user, 'reader');
  assert.equal(config.password, 'secret');
  assert.equal(config.connectionTimeoutMillis, 1500);
  assert.equal(config.statement_timeout, 2500);
  assert.equal(config.query_timeout, 2500);
  assert.equal(config.max, 5);
  assert.equal(config.ssl, true);
  assert.equal(config.application_name, 'custom');
});

test('postgres catalog — bound values — follow the placeholder order the plan emits', () => {
  const dialect = createPostgresDialect();
  const plan = dialect.catalogPlan(
    { schema: 'public' },
    { table: 'users', pattern: 'name', tables: ['users', 'orders'], limit: 50 },
  );
  assert.deepEqual(plan.values, ['public', 'users', '%name%', 'users', 'orders', 50]);
  assert.equal((plan.sql.match(/\$\d+/g) ?? []).length, plan.values.length);
  assert.match(plan.sql, /pg_class/);
  assert.match(plan.sql, /LEFT JOIN LATERAL/);
  assert.match(plan.sql, /ORDER BY n\.nspname, c\.relname, a\.attnum\s+LIMIT \$6/);
  assert.doesNotMatch(plan.sql, /sys\./);
});

test('postgres objects — list_tables — asks for objects, never for columns', () => {
  const dialect = createPostgresDialect();
  const plain = dialect.objectsPlan({ schema: 'public' });
  assert.deepEqual(plain.values, ['public']);
  assert.doesNotMatch(plain.sql, /pg_attribute/);
  assert.match(plain.sql, /ORDER BY n\.nspname, c\.relname;/);

  const metadata = dialect.objectsPlan({ schema: 'public' }, { includeMetadata: true, limit: 25 });
  assert.deepEqual(metadata.values, ['public', 25]);
  assert.match(metadata.sql, /reltuples/);
  assert.match(metadata.sql, /obj_description/);
  assert.match(metadata.sql, /ORDER BY n\.nspname, c\.relname LIMIT \$2;/);
});

test('postgres summary — get_schema_summary — groups columns per object in one query', () => {
  const dialect = createPostgresDialect();
  const plan = dialect.summaryPlan({ schema: 'public' });
  assert.deepEqual(plan.values, ['public']);
  assert.match(plan.sql, /COUNT\(a\.attnum\) AS column_count/);
  assert.match(plan.sql, /LEFT JOIN pg_attribute a/);
  assert.match(plan.sql, /GROUP BY n\.nspname, c\.relname, c\.relkind/);
});

test('postgres catalog — mapping — turns pg booleans and text flags into real booleans', () => {
  const dialect = createPostgresDialect();
  const [row] = dialect.mapCatalogRows([{
    schema_name: 'public',
    object_name: 'users',
    object_type: 'USER_TABLE',
    column_name: 'name',
    data_type: 'character varying(255)',
    max_length: '255',
    is_nullable: 'f',
    default_definition: null,
    is_primary_key: 't',
    is_foreign_key: 'NO',
    referenced_schema_name: null,
    referenced_object_name: null,
    referenced_column_name: null,
  }]);
  assert.equal(row.is_nullable, false);
  assert.equal(row.is_primary_key, true);
  assert.equal(row.is_foreign_key, false);
  assert.equal(row.max_length, 255);
});

test('postgres type names — every pg built-in type id is named', () => {
  const driverIds = new Set(Object.values(pg.types.builtins));
  for (const id of driverIds) {
    assert.ok(TYPE_NAMES[id], `missing PostgreSQL type name for OID ${id}`);
  }
  assert.equal(TYPE_NAMES[23], 'int4');
  assert.equal(TYPE_NAMES[25], 'text');
  assert.equal(TYPE_NAMES[3802], 'jsonb');
});

test('postgres manager — query — uses array rows, maps field types, and applies the row cap', async () => {
  const database = fakeDatabase({
    query: () => ({
      rows: [[1, 'one'], [2, 'two'], [3, 'three']],
      fields: [
        { name: 'id', dataTypeID: 23 },
        { name: 'name', dataTypeID: 1043 },
      ],
    }),
  });
  const result = await database.query('analytics', 'SELECT id, name FROM users', { rowLimit: 2 });
  assert.deepEqual(database.calls[0], ['ready', 'SELECT 1']);
  assert.equal(database.calls[1].text, 'SELECT id, name FROM users');
  assert.equal(database.calls[1].rowMode, 'array');
  assert.equal(database.calls[1].queryTimeout, 1000);
  assert.deepEqual(result.columns.map((column) => [column.name, column.data_type]), [
    ['id', 'int4'],
    ['name', 'varchar'],
  ]);
  assert.deepEqual(result.rows, [[1, 'one'], [2, 'two']]);
  assert.equal(result.row_count, 2);
  assert.equal(result.truncated, true);
  await database.close();
  assert.deepEqual(database.calls.at(-1), ['end']);
});

test('postgres manager — read-only — refuses a write before the pool opens', async () => {
  const database = fakeDatabase();
  await assert.rejects(
    () => database.query('analytics', 'DELETE FROM users'),
    (error) => error.code === 'READ_ONLY_VIOLATION',
  );
  assert.deepEqual(database.calls, []);
});

test('postgres manager — list_databases — reads pg_database', async () => {
  const database = fakeDatabase({
    query: () => ({ rows: [{ name: 'app' }, { name: 'postgres' }] }),
  });
  const details = await database.listConnectionDetails();
  assert.equal(details[0].read_only, true);
  assert.deepEqual(details[0].available_databases, ['app', 'postgres']);
  await database.close();
});

test('postgres manager — describe_table — returns columns, indexes, constraints, and table stats', async () => {
  const database = fakeDatabase({
    query: ({ text }) => {
      if (/a\.attidentity/.test(text)) {
        return {
          rows: [
            {
              column_name: 'id',
              data_type: 'bigint',
              is_nullable: false,
              default_definition: null,
              is_identity: true,
              is_computed: false,
              is_primary_key: true,
              comment: 'primary key',
            },
            {
              column_name: 'name',
              data_type: 'character varying(255)',
              is_nullable: true,
              default_definition: "'x'::character varying",
              is_identity: false,
              is_computed: true,
              is_primary_key: false,
              comment: null,
            },
          ],
        };
      }
      if (/FROM pg_index ix/.test(text)) {
        return {
          rows: [
            {
              index_name: 'users_pkey',
              index_type: 'btree',
              is_unique: true,
              is_primary_key: true,
              column_name: 'id',
              is_included: false,
            },
            {
              index_name: 'idx_users_name',
              index_type: 'btree',
              is_unique: false,
              is_primary_key: false,
              column_name: 'name',
              is_included: false,
            },
            {
              index_name: 'idx_users_cover',
              index_type: 'btree',
              is_unique: false,
              is_primary_key: false,
              column_name: 'email',
              is_included: true,
            },
          ],
        };
      }
      if (/FROM pg_constraint con/.test(text)) {
        return {
          rows: [
            {
              constraint_name: 'users_pkey',
              constraint_type: 'p',
              column_name: 'id',
              referenced_schema: null,
              referenced_table: null,
              referenced_column: null,
              definition: 'PRIMARY KEY (id)',
            },
            {
              constraint_name: 'uq_users_name',
              constraint_type: 'u',
              column_name: 'name',
              referenced_schema: null,
              referenced_table: null,
              referenced_column: null,
              definition: 'UNIQUE (name)',
            },
            {
              constraint_name: 'fk_users_dept',
              constraint_type: 'f',
              column_name: 'dept_id',
              referenced_schema: 'public',
              referenced_table: 'departments',
              referenced_column: 'id',
              definition: 'FOREIGN KEY (dept_id) REFERENCES departments(id)',
            },
            {
              constraint_name: 'chk_users_name',
              constraint_type: 'c',
              column_name: null,
              referenced_schema: null,
              referenced_table: null,
              referenced_column: null,
              definition: "CHECK ((name <> ''::text))",
            },
          ],
        };
      }
      if (/reltuples/.test(text)) {
        return { rows: [{ table_name: 'users', row_estimate: '12', comment: 'users table' }] };
      }
      return { rows: [] };
    },
  });
  const result = await database.describeTableDetails({
    connection: 'analytics',
    table: 'users',
  });
  assert.equal(result.schema, 'public');
  assert.deepEqual(result.columns, [
    {
      name: 'id',
      nullable: false,
      primary_key: true,
      type: 'bigint',
      identity: true,
      computed: false,
      comment: 'primary key',
    },
    {
      name: 'name',
      nullable: true,
      primary_key: false,
      type: 'character varying(255)',
      default: "'x'::character varying",
      identity: false,
      computed: true,
    },
  ]);
  assert.deepEqual(result.indexes, [
    {
      name: 'users_pkey',
      type: 'btree',
      unique: true,
      primary_key: true,
      key_columns: ['id'],
      included_columns: [],
    },
    {
      name: 'idx_users_name',
      type: 'btree',
      unique: false,
      primary_key: false,
      key_columns: ['name'],
      included_columns: [],
    },
    {
      name: 'idx_users_cover',
      type: 'btree',
      unique: false,
      primary_key: false,
      key_columns: [],
      included_columns: ['email'],
    },
  ]);
  assert.deepEqual(result.constraints, [
    { name: 'users_pkey', type: 'primary_key', columns: ['id'] },
    { name: 'uq_users_name', type: 'unique', columns: ['name'] },
    {
      name: 'fk_users_dept',
      type: 'foreign_key',
      columns: [{
        column: 'dept_id',
        referenced_schema: 'public',
        referenced_table: 'departments',
        referenced_column: 'id',
      }],
    },
    { name: 'chk_users_name', type: 'check', definition: "((name <> ''::text))" },
  ]);
  assert.equal(result.row_estimate, 12);
  assert.equal(result.comment, 'users table');
});

test('postgres explain_query — summary — ranks the plan nodes and reports planning time', async () => {
  const plan = [{
    Plan: {
      'Node Type': 'Sort',
      'Startup Cost': 10,
      'Total Cost': 20,
      'Plan Rows': 5,
      'Plan Width': 8,
      Plans: [
        {
          'Node Type': 'Seq Scan',
          'Relation Name': 'users',
          'Startup Cost': 0,
          'Total Cost': 15,
          'Plan Rows': 100,
          'Plan Width': 4,
        },
        {
          'Node Type': 'Index Scan',
          'Relation Name': 'orders',
          'Index Name': 'idx_orders_user',
          'Startup Cost': 0,
          'Total Cost': 12,
          'Plan Rows': 10,
          'Plan Width': 8,
        },
      ],
    },
    'Planning Time': 0.12,
  }];
  const database = fakeDatabase({
    query: () => ({ rows: [{ 'QUERY PLAN': plan }] }),
  });
  const result = await database.explainQuery('analytics', 'SELECT * FROM users');
  assert.equal(result.dialect, 'postgres');
  assert.equal(result.format, 'summary');
  assert.equal(result.estimated_cost, 20);
  assert.equal(result.planning_time_ms, 0.12);
  assert.deepEqual(result.top_operations.map((operation) => operation.node_type), [
    'Sort',
    'Seq Scan',
    'Index Scan',
  ]);
  assert.deepEqual(result.top_operations[2], {
    node_type: 'Index Scan',
    relation_name: 'orders',
    index_name: 'idx_orders_user',
    startup_cost: 0,
    total_cost: 12,
    plan_rows: 10,
    plan_width: 8,
  });
  assert.equal(
    database.calls.find((call) => call.text?.startsWith('EXPLAIN')).text,
    'EXPLAIN (FORMAT JSON) SELECT * FROM users',
  );
  await database.close();
});

test('postgres explain_query — raw — returns the engine plan and fails closed over the cap', async () => {
  const plan = [{ Plan: { 'Node Type': 'Result', 'Total Cost': 1 } }];
  const database = fakeDatabase({
    maxResultBytes: 150,
    query: () => ({ rows: [{ 'QUERY PLAN': plan }] }),
  });
  const raw = await database.explainQuery('analytics', 'SELECT 1', { format: 'raw' });
  assert.equal(raw.format, 'raw');
  assert.deepEqual(raw.plan, plan);

  const tools = createDatabaseTools({ database });
  const result = await tools.explain_query({
    connection: 'analytics',
    sql: 'SELECT 1',
    format: 'raw',
  });
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.reason, 'result exceeds max_result_bytes');
  await database.close();
});

test('postgres explain_query — summary — omits planning time when the engine does not report it', async () => {
  const plan = [{
    Plan: {
      'Node Type': 'Result',
      'Startup Cost': 0,
      'Total Cost': 0.01,
      'Plan Rows': 1,
      'Plan Width': 4,
    },
  }];
  const database = fakeDatabase({
    query: () => ({ rows: [{ 'QUERY PLAN': plan }] }),
  });
  const result = await database.explainQuery('analytics', 'SELECT 1');
  assert.equal(result.estimated_cost, 0.01);
  assert.equal('planning_time_ms' in result, false);
  await database.close();
});

test('postgres explain_query — write on a writable connection — refuses before opening a pool', async () => {
  const database = fakeDatabase({ readOnly: false });
  await assert.rejects(
    () => database.explainQuery('analytics', 'UPDATE users SET name = 1'),
    (error) => error.code === 'READ_ONLY_VIOLATION',
  );
  assert.deepEqual(database.calls, []);
  await database.close();
});

test('postgres recovery — invalid column — looks up available columns and appends a bounded hint', async () => {
  const database = fakeDatabase({
    query: ({ text }) => {
      if (/SELECT missing FROM public\.users/.test(text)) {
        throw new Error('column "missing" does not exist');
      }
      if (/pg_attribute a/.test(text)) {
        return {
          rows: [
            { object_name: 'users', column_name: 'id' },
            { object_name: 'users', column_name: 'name' },
          ],
        };
      }
      return { rows: [] };
    },
  });
  await assert.rejects(
    () => database.query('analytics', 'SELECT missing FROM public.users'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message.includes('column "missing" does not exist')
      && error.message.includes('Available columns for public.users')
      && error.message.includes('id')
      && error.message.includes('name'),
  );
  await database.close();
});

test('postgres recovery — qualified invalid column — resolves the table from the SQL and hints columns', async () => {
  const database = fakeDatabase({
    query: ({ text }) => {
      if (/SELECT u\.bonus FROM public\.users u/.test(text)) {
        throw new Error('column u.bonus does not exist');
      }
      if (/pg_attribute a/.test(text)) {
        return {
          rows: [
            { object_name: 'users', column_name: 'id' },
            { object_name: 'users', column_name: 'name' },
          ],
        };
      }
      return { rows: [] };
    },
  });
  await assert.rejects(
    () => database.query('analytics', 'SELECT u.bonus FROM public.users u'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message.includes('column u.bonus does not exist')
      && error.message.includes('Available columns for public.users')
      && error.message.includes('id')
      && error.message.includes('name'),
  );
  await database.close();
});

test('postgres recovery — missing table — looks up similar objects in the schema', async () => {
  const database = fakeDatabase({
    query: ({ text }) => {
      if (/SELECT \* FROM public\.userss/.test(text)) {
        throw new Error('relation "public.userss" does not exist');
      }
      if (/obj_description/.test(text) || /relname AS object_name/.test(text)) {
        return { rows: [{ object_name: 'users' }, { object_name: 'orders' }] };
      }
      return { rows: [] };
    },
  });
  await assert.rejects(
    () => database.query('analytics', 'SELECT * FROM public.userss'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message.includes('relation "public.userss" does not exist')
      && error.message.includes('Similar tables or views in public')
      && error.message.includes('users'),
  );
  await database.close();
});

test('postgres classifyQueryError — recognizes PostgreSQL missing column and relation messages', () => {
  assert.deepEqual(
    classifyQueryError(
      'column "missing" does not exist',
      'SELECT missing FROM public.users',
    ),
    {
      kind: 'invalid_column',
      missing: 'missing',
      tables: [{ schema: 'public', table: 'users' }],
    },
  );
  assert.deepEqual(
    classifyQueryError(
      'relation "public.userss" does not exist',
      'SELECT * FROM public.userss',
    ),
    {
      kind: 'invalid_object',
      missing: 'public.userss',
      schema: 'public',
      table: 'userss',
    },
  );
  for (const message of [
    'column u.bonus does not exist',
    'column users.bonus does not exist',
    'column public.users.bonus does not exist',
    'column "users"."bonus" does not exist',
    'column "U".bonus does not exist',
  ]) {
    assert.deepEqual(
      classifyQueryError(message, 'SELECT * FROM public.users'),
      {
        kind: 'invalid_column',
        missing: 'bonus',
        tables: [{ schema: 'public', table: 'users' }],
      },
      message,
    );
  }
});
