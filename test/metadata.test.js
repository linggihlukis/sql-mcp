import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseManager } from '../src/database.js';
import { createMssqlDialect } from '../src/dialects/mssql.js';
import { createMysqlDialect } from '../src/dialects/mysql.js';
import { createDatabaseTools } from '../src/tools/database-tools.js';

function mssqlDatabase({ objectsRows = [], metadataSets = [], maxResultBytes = 262_144 }) {
  const calls = [];
  class FakePool {
    constructor(config) {
      this.config = config;
      this.connected = true;
    }

    async connect() {
      return this;
    }

    request() {
      const inputs = {};
      return {
        input(name, value) {
          inputs[name] = value;
          calls.push(['input', name, value]);
        },
        async query(text) {
          calls.push(['query', text]);
          if (/is_identity/i.test(text)) {
            return { recordsets: metadataSets, recordset: metadataSets[0] ?? [] };
          }
          return { recordset: objectsRows };
        },
      };
    }

    async close() {}
  }

  const database = new DatabaseManager(
    {
      connections: [{
        name: 'local',
        db_type: 'mssql',
        host: '127.0.0.1',
        port: 1433,
        database: 'master',
        username: 'reader',
        password: 'secret',
        read_only: true,
        max_row_limit: 500,
        max_result_bytes: maxResultBytes,
        query_timeout_ms: 1000,
        connection_timeout_ms: 1000,
        options: { encrypt: false, trustServerCertificate: true },
      }],
    },
    { dialects: { mssql: createMssqlDialect({ driver: { ConnectionPool: FakePool } }) } },
  );
  database.calls = calls;
  return database;
}

function mysqlDatabase({
  objectRows = [],
  columnsRows = [],
  indexRows = [],
  constraintRows = [],
  checkRows = [],
  checkFails = false,
  tableRows = [],
  maxResultBytes = 262_144,
}) {
  const calls = [];
  class FakePool {
    async query(options) {
      if (typeof options === 'string') return [[{ ping: 1 }], []];
      calls.push({ sql: options.sql, values: options.values });
      if (/CHECK_CONSTRAINTS/.test(options.sql)) {
        if (checkFails) throw new Error("Table 'information_schema.CHECK_CONSTRAINTS' doesn't exist");
        return [checkRows, []];
      }
      if (/information_schema\.COLUMNS c/.test(options.sql) && /COLUMN_COMMENT/.test(options.sql)) {
        return [columnsRows, []];
      }
      if (/information_schema\.STATISTICS/.test(options.sql)) return [indexRows, []];
      if (/information_schema\.TABLE_CONSTRAINTS tc/.test(options.sql)) return [constraintRows, []];
      if (/FROM information_schema\.TABLES t/.test(options.sql)) return [objectRows, []];
      if (/TABLE_ROWS AS row_estimate/.test(options.sql)) return [tableRows, []];
      return [[], []];
    }

    async end() {}
  }

  const database = new DatabaseManager(
    {
      connections: [{
        name: 'laragon',
        db_type: 'mysql',
        host: '127.0.0.1',
        port: 3306,
        database: 'eosys',
        username: 'eosys',
        password: '',
        read_only: true,
        max_row_limit: 500,
        max_result_bytes: maxResultBytes,
        query_timeout_ms: 1000,
        connection_timeout_ms: 1000,
        options: {},
      }],
    },
    { dialects: { mysql: createMysqlDialect({ driver: { createPool: () => new FakePool() } }) } },
  );
  database.calls = calls;
  return database;
}

const mssqlMetadataSets = [
  [
    {
      column_name: 'Id',
      data_type: 'int',
      is_nullable: false,
      default_definition: null,
      is_identity: true,
      is_computed: false,
      is_primary_key: 1,
      comment: 'primary key',
    },
    {
      column_name: 'Total',
      data_type: 'decimal',
      is_nullable: true,
      default_definition: '((0))',
      is_identity: false,
      is_computed: true,
      is_primary_key: 0,
      comment: null,
    },
  ],
  [
    {
      index_name: 'PK_Orders',
      index_type: 'CLUSTERED',
      is_unique: 1,
      is_primary_key: 1,
      is_unique_constraint: 0,
      filter_definition: null,
      column_name: 'Id',
      is_included_column: 0,
    },
    {
      index_name: 'IX_Orders_Total',
      index_type: 'NONCLUSTERED',
      is_unique: 0,
      is_primary_key: 0,
      is_unique_constraint: 0,
      filter_definition: '([Total]>(0))',
      column_name: 'Total',
      is_included_column: 0,
    },
  ],
  [{ constraint_name: 'PK_Orders', constraint_type: 'PRIMARY_KEY_CONSTRAINT', column_name: 'Id' }],
  [{ constraint_name: 'CK_Total', definition: '([Total]>=(0))' }],
  [{
    constraint_name: 'FK_Orders_User',
    column_name: 'UserId',
    referenced_schema: 'dbo',
    referenced_table: 'Users',
    referenced_column: 'Id',
  }],
  [{ table_name: 'Orders', object_type: 'USER_TABLE', row_estimate: 42, comment: 'orders table' }],
];

test('list_tables — default shape — still a bare name and type array without metadata fields', async () => {
  const database = mssqlDatabase({
    objectsRows: [
      { schema_name: 'dbo', object_name: 'Orders', object_type: 'USER_TABLE', row_estimate: 42, comment: 'orders' },
      { schema_name: 'dbo', object_name: 'vOrders', object_type: 'VIEW', row_estimate: null, comment: null },
    ],
  });
  const tools = createDatabaseTools({ database });
  const value = JSON.parse((await tools.list_tables({ connection: 'local' })).content[0].text);
  assert.deepEqual(value, [
    { name: 'Orders', type: 'table' },
    { name: 'vOrders', type: 'view' },
  ]);
});

test('mssql list_tables — include_metadata — adds row estimate and comment', async () => {
  const database = mssqlDatabase({
    objectsRows: [
      { schema_name: 'dbo', object_name: 'Orders', object_type: 'USER_TABLE', row_estimate: 42, comment: 'orders' },
      { schema_name: 'dbo', object_name: 'vOrders', object_type: 'VIEW', row_estimate: null, comment: null },
    ],
  });
  const tools = createDatabaseTools({ database });
  const value = JSON.parse(
    (await tools.list_tables({ connection: 'local', include_metadata: true })).content[0].text,
  );
  assert.deepEqual(value, [
    { name: 'Orders', type: 'table', row_estimate: 42, comment: 'orders' },
    { name: 'vOrders', type: 'view', row_estimate: null, comment: null },
  ]);
  const statement = database.calls.find(([kind]) => kind === 'query')[1];
  assert.match(statement, /sys\.partitions/);
  assert.match(statement, /MS_Description/);
});

test('mssql describe_table — include_metadata — returns columns, indexes, constraints, and table stats', async () => {
  const database = mssqlDatabase({ metadataSets: mssqlMetadataSets });
  const tools = createDatabaseTools({ database });
  const result = await tools.describe_table({ connection: 'local', table: 'Orders', include_metadata: true });
  const value = JSON.parse(result.content[0].text);
  assert.equal(value.schema, 'dbo');
  assert.equal(value.table, 'Orders');
  assert.deepEqual(value.columns, [
    {
      name: 'Id',
      nullable: false,
      primary_key: true,
      type: 'int',
      identity: true,
      computed: false,
      comment: 'primary key',
    },
    {
      name: 'Total',
      nullable: true,
      primary_key: false,
      type: 'decimal',
      default: '((0))',
      identity: false,
      computed: true,
    },
  ]);
  assert.deepEqual(value.indexes, [
    {
      name: 'PK_Orders',
      type: 'clustered',
      unique: true,
      primary_key: true,
      unique_constraint: false,
      key_columns: ['Id'],
      included_columns: [],
    },
    {
      name: 'IX_Orders_Total',
      type: 'nonclustered',
      unique: false,
      primary_key: false,
      unique_constraint: false,
      filter: '([Total]>(0))',
      key_columns: ['Total'],
      included_columns: [],
    },
  ]);
  assert.deepEqual(value.constraints, [
    { name: 'PK_Orders', type: 'primary_key', columns: ['Id'] },
    { name: 'CK_Total', type: 'check', definition: '([Total]>=(0))' },
    {
      name: 'FK_Orders_User',
      type: 'foreign_key',
      columns: [{
        column: 'UserId',
        referenced_schema: 'dbo',
        referenced_table: 'Users',
        referenced_column: 'Id',
      }],
    },
  ]);
  assert.equal(value.row_estimate, 42);
  assert.equal(value.comment, 'orders table');
  assert.equal(database.calls.filter(([kind]) => kind === 'query').length, 1);
  assert.deepEqual(database.calls.filter(([kind]) => kind === 'input'), [
    ['input', 'schema', 'dbo'],
    ['input', 'table', 'Orders'],
  ]);
});

test('mssql describe_table — include_metadata — missing table still throws TABLE_NOT_FOUND', async () => {
  const database = mssqlDatabase({ metadataSets: [] });
  const tools = createDatabaseTools({ database });
  await assert.rejects(
    () => tools.describe_table({ connection: 'local', table: 'Missing', include_metadata: true }),
    (error) => error.code === 'TABLE_NOT_FOUND',
  );
});

test('mssql describe_table — include_metadata — truncates columns within max_result_bytes', async () => {
  const columns = Array.from({ length: 100 }, (_, index) => ({
    column_name: `Column_${String(index).padStart(3, '0')}_With_A_Long_Descriptive_Name`,
    data_type: 'nvarchar',
    is_nullable: true,
    default_definition: null,
    is_identity: false,
    is_computed: false,
    is_primary_key: false,
    comment: 'a comment that adds a little weight',
  }));
  const database = mssqlDatabase({
    metadataSets: [columns, [], [], [], [], [{ table_name: 'Wide', row_estimate: 1, comment: null }]],
    maxResultBytes: 4096,
  });
  const tools = createDatabaseTools({ database });
  const result = await tools.describe_table({ connection: 'local', table: 'Wide', include_metadata: true });
  const text = result.content[0].text;
  const value = JSON.parse(text);
  assert.equal(value.truncated, true);
  assert.equal(value.total_count, 100);
  assert.ok(value.columns.length < 100 && value.columns.length > 0);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 4096);
});

const mysqlMetadata = {
  columnsRows: [
    {
      column_name: 'id',
      data_type: 'bigint',
      is_nullable: 'NO',
      default_definition: null,
      is_primary_key: 1,
      extra: 'auto_increment',
      comment: 'primary key',
    },
    {
      column_name: 'name',
      data_type: 'varchar',
      is_nullable: 'YES',
      default_definition: null,
      is_primary_key: 0,
      extra: 'VIRTUAL GENERATED',
      comment: '',
    },
  ],
  indexRows: [
    { index_name: 'PRIMARY', non_unique: 0, index_type: 'BTREE', column_name: 'id' },
    { index_name: 'idx_name', non_unique: 1, index_type: 'BTREE', column_name: 'name' },
  ],
  constraintRows: [
    { constraint_name: 'PRIMARY', constraint_type: 'PRIMARY KEY', column_name: 'id' },
    {
      constraint_name: 'fk_dept',
      constraint_type: 'FOREIGN KEY',
      column_name: 'dept_id',
      referenced_schema: 'eosys',
      referenced_table: 'departments',
      referenced_column: 'id',
    },
    { constraint_name: 'uq_name', constraint_type: 'UNIQUE', column_name: 'name' },
  ],
  checkRows: [{ constraint_name: 'chk_name', definition: "(`name` <> '')" }],
  tableRows: [{ table_name: 'users', object_type: 'BASE TABLE', row_estimate: 12, comment: 'users table' }],
};

test('mysql describe_table — include_metadata — returns the richer metadata shape', async () => {
  const database = mysqlDatabase(mysqlMetadata);
  const tools = createDatabaseTools({ database });
  const result = await tools.describe_table({ connection: 'laragon', table: 'users', include_metadata: true });
  const value = JSON.parse(result.content[0].text);
  assert.equal(value.schema, 'eosys');
  assert.equal(value.table, 'users');
  assert.deepEqual(value.columns, [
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
      type: 'varchar',
      identity: false,
      computed: true,
    },
  ]);
  assert.deepEqual(value.indexes, [
    {
      name: 'PRIMARY',
      type: 'btree',
      unique: true,
      primary_key: true,
      key_columns: ['id'],
      included_columns: [],
    },
    {
      name: 'idx_name',
      type: 'btree',
      unique: false,
      primary_key: false,
      key_columns: ['name'],
      included_columns: [],
    },
  ]);
  assert.deepEqual(value.constraints, [
    { name: 'PRIMARY', type: 'primary_key', columns: ['id'] },
    { name: 'uq_name', type: 'unique', columns: ['name'] },
    {
      name: 'fk_dept',
      type: 'foreign_key',
      columns: [{
        column: 'dept_id',
        referenced_schema: 'eosys',
        referenced_table: 'departments',
        referenced_column: 'id',
      }],
    },
    { name: 'chk_name', type: 'check', definition: "(`name` <> '')" },
  ]);
  assert.equal(value.row_estimate, 12);
  assert.equal(value.comment, 'users table');
});

test('mysql describe_table — include_metadata — missing CHECK_CONSTRAINTS falls back without failing', async () => {
  const database = mysqlDatabase({ ...mysqlMetadata, checkFails: true });
  const tools = createDatabaseTools({ database });
  const result = await tools.describe_table({ connection: 'laragon', table: 'users', include_metadata: true });
  const value = JSON.parse(result.content[0].text);
  assert.deepEqual(
    value.constraints.map((constraint) => constraint.type),
    ['primary_key', 'unique', 'foreign_key'],
  );
});

test('mysql list_tables — include_metadata — adds row estimate and comment', async () => {
  const database = mysqlDatabase({
    objectRows: [
      { schema_name: 'eosys', object_name: 'users', object_type: 'USER_TABLE', row_estimate: 12, comment: 'users table' },
      { schema_name: 'eosys', object_name: 'v_users', object_type: 'VIEW', row_estimate: null, comment: '' },
    ],
  });
  const tools = createDatabaseTools({ database });
  const value = JSON.parse(
    (await tools.list_tables({ connection: 'laragon', include_metadata: true })).content[0].text,
  );
  assert.deepEqual(value, [
    { name: 'users', type: 'table', row_estimate: 12, comment: 'users table' },
    { name: 'v_users', type: 'view', row_estimate: null, comment: '' },
  ]);
  assert.match(database.calls[0].sql, /TABLE_ROWS AS row_estimate/);
  assert.match(database.calls[0].sql, /TABLE_COMMENT AS comment/);
});
