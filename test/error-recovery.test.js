import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { DatabaseManager } from '../src/database.js';
import { classifyQueryError as classifyMssql, createMssqlDialect } from '../src/dialects/mssql.js';
import { classifyQueryError as classifyMysql, createMysqlDialect } from '../src/dialects/mysql.js';
import { rankSimilarNames } from '../src/error-recovery.js';

function mssqlDatabase({ queryError, objects = [], columnsByTable = {}, patternRows = [], recoveryFails = false }) {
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
      const request = new EventEmitter();
      const inputs = {};
      request.stream = false;
      request.input = (name, value) => {
        inputs[name] = value;
      };
      request.query = (text) => {
        calls.push({ text, inputs: { ...inputs }, timeout: request.timeout });
        if (request.stream) {
          request.emit('error', new Error(queryError));
          return undefined;
        }
        if (recoveryFails) throw new Error('recovery lookup failed');
        if (/c\.name AS column_name/i.test(text)) {
          if (inputs.table) return Promise.resolve({ recordset: columnsByTable[inputs.table] ?? [] });
          if (inputs.pattern) return Promise.resolve({ recordset: patternRows });
          return Promise.resolve({ recordset: [] });
        }
        if (/o\.type_desc AS object_type/i.test(text)) {
          return Promise.resolve({ recordset: objects });
        }
        return Promise.resolve({ recordset: [] });
      };
      return request;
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
        max_result_bytes: 262_144,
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

function mysqlDatabase({ queryError, objects = [], columnsByTable = {}, patternRows = [] }) {
  const calls = [];
  class FakePool {
    async query(options) {
      if (typeof options === 'string') return [[{ ping: 1 }], []];
      calls.push({ sql: options.sql, values: options.values, timeout: options.timeout });
      if (options.rowsAsArray) throw new Error(queryError);
      if (/c\.COLUMN_NAME AS column_name/i.test(options.sql)) {
        const pattern = (options.values ?? []).find(
          (value) => typeof value === 'string' && value.startsWith('%'),
        );
        if (pattern) return [patternRows, []];
        const table = options.values?.[1];
        return [columnsByTable[table] ?? [], []];
      }
      if (/FROM information_schema\.TABLES/i.test(options.sql)) return [objects, []];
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
        max_result_bytes: 262_144,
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

const mssql = createMssqlDialect();
const mysql = createMysqlDialect();

test('table references — mssql — schema, alias, join, comma list, subquery, comments, strings', () => {
  assert.deepEqual(
    mssql.extractTableReferences(
      'SELECT u.Id FROM dbo.Users u JOIN [Sales].[Order Details] od ON od.UserId = u.Id',
    ),
    [
      { schema: 'dbo', table: 'Users' },
      { schema: 'Sales', table: 'Order Details' },
    ],
  );
  assert.deepEqual(
    mssql.extractTableReferences('SELECT * FROM dbo.A a, dbo.B b WHERE a.Id = b.Id'),
    [
      { schema: 'dbo', table: 'A' },
      { schema: 'dbo', table: 'B' },
    ],
  );
  assert.deepEqual(
    mssql.extractTableReferences(
      'SELECT * FROM (SELECT * FROM dbo.Inner) x JOIN dbo.Outer o ON o.Id = x.Id',
    ),
    [
      { schema: 'dbo', table: 'Inner' },
      { schema: 'dbo', table: 'Outer' },
    ],
  );
  assert.deepEqual(
    mssql.extractTableReferences(
      "SELECT 'FROM dbo.Fake' AS s -- FROM dbo.Comment\nFROM dbo.Real /* JOIN dbo.Hidden */",
    ),
    [{ schema: 'dbo', table: 'Real' }],
  );
  assert.deepEqual(
    mssql.extractTableReferences('UPDATE dbo.Users SET Name = \'x\''),
    [{ schema: 'dbo', table: 'Users' }],
  );
  assert.deepEqual(
    mssql.extractTableReferences('INSERT INTO dbo.Logs (Id) VALUES (1)'),
    [{ schema: 'dbo', table: 'Logs' }],
  );
  assert.deepEqual(
    mssql.extractTableReferences('SELECT * FROM dbo.Users u JOIN dbo.Users v ON u.Id = v.Id'),
    [{ schema: 'dbo', table: 'Users' }],
  );
});

test('table references — mysql — backtick identifiers and unqualified names', () => {
  assert.deepEqual(
    mysql.extractTableReferences(
      'SELECT * FROM `eosys`.`departments` d JOIN `alarms` a ON a.id = d.id',
    ),
    [
      { schema: 'eosys', table: 'departments' },
      { schema: null, table: 'alarms' },
    ],
  );
});

test('classifyQueryError — mssql — invalid column and invalid object', () => {
  assert.deepEqual(
    classifyMssql("Invalid column name 'IsEnable'.", 'SELECT IsEnable FROM dbo.Users'),
    {
      kind: 'invalid_column',
      missing: 'IsEnable',
      tables: [{ schema: 'dbo', table: 'Users' }],
    },
  );
  assert.deepEqual(
    classifyMssql("Invalid object name 'dbo.FACT_Approval'.", 'SELECT * FROM dbo.FACT_Approval'),
    {
      kind: 'invalid_object',
      missing: 'dbo.FACT_Approval',
      schema: 'dbo',
      table: 'FACT_Approval',
    },
  );
  assert.equal(classifyMssql('Login failed for user.', 'SELECT 1'), null);
});

test('classifyQueryError — mysql — unknown column and missing table', () => {
  assert.deepEqual(
    classifyMysql("Unknown column 'IsEnable' in 'field list'", 'SELECT IsEnable FROM departments'),
    {
      kind: 'invalid_column',
      missing: 'IsEnable',
      tables: [{ schema: null, table: 'departments' }],
    },
  );
  assert.deepEqual(
    classifyMysql("Table 'eosys.departments' doesn't exist", 'SELECT * FROM departments'),
    {
      kind: 'invalid_object',
      missing: 'eosys.departments',
      schema: 'eosys',
      table: 'departments',
    },
  );
  assert.deepEqual(
    classifyMysql("Unknown table 'departments'", 'SELECT * FROM departments'),
    {
      kind: 'invalid_object',
      missing: 'departments',
      schema: null,
      table: 'departments',
    },
  );
  assert.equal(classifyMysql('Access denied for user.', 'SELECT 1'), null);
});

test('rankSimilarNames — case-insensitive — close names first', () => {
  assert.deepEqual(
    rankSimilarNames('fACT_approval', ['Users', 'FACT_Approval_Archive', 'FACT_Approval']),
    ['FACT_Approval', 'FACT_Approval_Archive', 'Users'],
  );
});

test('mssql recovery — invalid column — returns available columns ordered by closeness', async () => {
  const database = mssqlDatabase({
    queryError: "Invalid column name 'IsEnable'.",
    columnsByTable: {
      Users: [
        { object_name: 'Users', column_name: 'Id' },
        { object_name: 'Users', column_name: 'Name' },
        { object_name: 'Users', column_name: 'IsEnableFlag' },
      ],
    },
  });
  await assert.rejects(
    () => database.query('local', 'SELECT IsEnable FROM dbo.Users'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message.includes('Available columns for dbo.Users: IsEnableFlag, ')
      && error.message.includes('Id')
      && error.message.includes('Name')
      && error.message.includes("Invalid column name 'IsEnable'."),
  );
  const lookup = database.calls.find((call) => /c\.name AS column_name/i.test(call.text));
  assert.ok(lookup);
  assert.equal(lookup.timeout, 1000);
  assert.equal(lookup.inputs.limit, 100);
  assert.match(lookup.text, /TOP \(@limit\)/);
  await database.close();
});

test('mssql recovery — invalid object — returns similar tables or views', async () => {
  const database = mssqlDatabase({
    queryError: "Invalid object name 'dbo.FACT_Approval'.",
    objects: [
      { object_name: 'Users' },
      { object_name: 'FACT_Approval_Archive' },
      { object_name: 'FACT_Approval' },
    ],
  });
  await assert.rejects(
    () => database.query('local', 'SELECT * FROM dbo.FACT_Approval'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message.includes(
        'Similar tables or views in dbo: FACT_Approval, FACT_Approval_Archive, Users. Use list_tables to see all objects.',
      ),
  );
  const lookup = database.calls.find((call) => /o\.type_desc AS object_type/i.test(call.text));
  assert.ok(lookup);
  assert.equal(lookup.timeout, 1000);
  assert.equal(lookup.inputs.limit, 1000);
  assert.equal(lookup.inputs.schema, 'dbo');
  await database.close();
});

test('mssql recovery — lookup failure — falls back to the exact existing hint', async () => {
  const database = mssqlDatabase({
    queryError: "Invalid column name 'IsEnable'.",
    recoveryFails: true,
  });
  await assert.rejects(
    () => database.query('local', 'SELECT IsEnable FROM dbo.Users'),
    (error) => error.message === "SQL query failed: Invalid column name 'IsEnable'. Use describe_table or search_columns to verify the column name for this connection and database.",
  );
  await database.close();
});

test('mssql recovery — wide column list — suffix stays within the byte budget', async () => {
  const columns = Array.from({ length: 100 }, (_, index) => ({
    object_name: 'Users',
    column_name: `Column_${String(index).padStart(3, '0')}_With_A_Very_Long_Descriptive_Name`,
  }));
  const database = mssqlDatabase({
    queryError: "Invalid column name 'Missing'.",
    columnsByTable: { Users: columns },
  });
  let message = '';
  await assert.rejects(
    () => database.query('local', 'SELECT Missing FROM dbo.Users'),
    (error) => {
      message = error.message;
      return error.code === 'QUERY_FAILED';
    },
  );
  const prefix = "SQL query failed: Invalid column name 'Missing'. ";
  assert.ok(message.startsWith(prefix));
  const suffix = message.slice(prefix.length);
  assert.ok(Buffer.byteLength(suffix, 'utf8') <= 1500, `suffix was ${Buffer.byteLength(suffix, 'utf8')} bytes`);
  assert.match(suffix, /\(\+\d+ more\)/);
  await database.close();
});

test('mssql recovery — invalid column with no resolvable table — falls back to pattern matches', async () => {
  const database = mssqlDatabase({
    queryError: "Invalid column name 'IsEnable'.",
    patternRows: [
      { object_name: 'Users', column_name: 'IsEnableFlag' },
      { object_name: 'Accounts', column_name: 'IsEnable' },
    ],
  });
  await assert.rejects(
    () => database.query('local', 'SELECT IsEnable'),
    (error) => error.message.includes(
      'Columns matching "IsEnable": Users.IsEnableFlag, Accounts.IsEnable.',
    ),
  );
  await database.close();
});

test('mysql recovery — unknown column — returns available columns for the referenced table', async () => {
  const database = mysqlDatabase({
    queryError: "Unknown column 'IsEnable' in 'field list'",
    columnsByTable: {
      departments: [
        { object_name: 'departments', column_name: 'id' },
        { object_name: 'departments', column_name: 'name' },
        { object_name: 'departments', column_name: 'is_enable' },
      ],
    },
  });
  await assert.rejects(
    () => database.query('laragon', 'SELECT IsEnable FROM departments'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message.includes('Available columns for eosys.departments: is_enable, ')
      && error.message.includes('id')
      && error.message.includes('name'),
  );
  const lookup = database.calls.find((call) => /c\.COLUMN_NAME AS column_name/i.test(call.sql));
  assert.ok(lookup);
  assert.equal(lookup.timeout, 1000);
  assert.match(lookup.sql, /LIMIT \?/);
  assert.deepEqual(lookup.values, ['eosys', 'departments', 100]);
  await database.close();
});

test('mysql recovery — unknown table — returns similar tables or views', async () => {
  const database = mysqlDatabase({
    queryError: "Table 'eosys.departments' doesn't exist",
    objects: [
      { object_name: 'alarms' },
      { object_name: 'departments_archive' },
      { object_name: 'departments' },
    ],
  });
  await assert.rejects(
    () => database.query('laragon', 'SELECT * FROM departments'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message.includes('Similar tables or views in eosys: departments, ')
      && error.message.includes('alarms')
      && error.message.includes('departments_archive')
      && error.message.includes('Use list_tables to see all objects.'),
  );
  const lookup = database.calls.find((call) => /FROM information_schema\.TABLES/i.test(call.sql));
  assert.ok(lookup);
  assert.match(lookup.sql, /LIMIT \?/);
  assert.deepEqual(lookup.values, ['eosys', 1000]);
  await database.close();
});
