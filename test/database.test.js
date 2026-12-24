import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { DatabaseManager, assertReadOnlyQuery, normalizeResult } from '../src/database.js';
import { createMssqlDialect, quoteIdentifier, quoteMultipartIdentifier } from '../src/dialects/mssql.js';

function fakeConfig() {
  return {
    connections: [
      {
        name: 'local',
        db_type: 'mssql',
        host: '127.0.0.1',
        port: 1433,
        database: 'master',
        username: 'reader',
        password: 'secret',
        read_only: true,
        max_row_limit: 2,
        query_timeout_ms: 1000,
        connection_timeout_ms: 1000,
        options: { encrypt: false, trustServerCertificate: true },
      },
    ],
  };
}

function managerWithConnections() {
  return new DatabaseManager({
    connections: [
      { name: 'sqlserver_prod', db_type: 'mssql', database: 'Uranus' },
      { name: 'mysql_local', db_type: 'mysql', database: 'eosys' },
    ],
  });
}

function managerWithQueryError(message) {
  class ErrorPool {
    async connect() {
      return this;
    }

    request() {
      const request = new EventEmitter();
      request.query = () => {
        request.emit('error', new Error(message));
      };
      return request;
    }

    async close() {}
  }

  return new DatabaseManager(fakeConfig(), {
    dialects: { mssql: createMssqlDialect({ driver: { ConnectionPool: ErrorPool } }) },
  });
}

test('quoteIdentifier — valid SQL Server identifier — brackets the identifier', () => {
  assert.equal(quoteIdentifier('Order'), '[Order]');
  assert.equal(quoteMultipartIdentifier('dbo.Order'), '[dbo].[Order]');
});

test('quoteIdentifier — invalid identifier — rejects SQL injection syntax', () => {
  assert.throws(() => quoteIdentifier('users; DROP TABLE users'), /Invalid identifier/);
  assert.throws(() => quoteMultipartIdentifier('dbo.users.name.more'), /Invalid identifier/);
});

test('normalizeResult — row limit — returns DB Atelier-compatible result shape', () => {
  const result = normalizeResult(
    {
      columns: {
        id: { type: { name: 'int' } },
        name: { type: { name: 'varchar' } },
      },
      recordset: [
        { id: 1, name: 'one' },
        { id: 2, name: 'two' },
        { id: 3, name: 'three' },
      ],
    },
    2,
    3,
  );

  assert.deepEqual(result.columns.map((column) => column.name), ['id', 'name']);
  assert.deepEqual(result.rows, [[1, 'one'], [2, 'two']]);
  assert.equal(result.row_count, 2);
  assert.equal(result.truncated, true);
});

test('normalizeResult — mssql arrayRowMode metadata — reads the per-recordset column array', () => {
  // Captured from mssql 12.7.2 against SQL Server 2022 with request.arrayRowMode = true:
  // result.columns is an array with one entry per recordset, and each entry is that recordset's
  // column descriptors. result.recordset holds value arrays aligned to columns[0].
  const result = normalizeResult({
    columns: [[
      { index: 0, name: 'Id', nullable: false, type: { declaration: 'int' } },
      { index: 1, name: 'Name', nullable: true, type: { declaration: 'varchar' } },
      { index: 2, name: 'IsEnable', nullable: true, type: { declaration: 'tinyint' } },
    ]],
    recordset: [[1, 'BBM1', 1], [2, 'BBM2', 1]],
  }, 500, 2);
  assert.deepEqual(result.columns, [
    { name: 'Id', data_type: 'int', default_value: null, is_nullable: false, is_primary_key: false, is_foreign_key: false },
    { name: 'Name', data_type: 'varchar', default_value: null, is_nullable: true, is_primary_key: false, is_foreign_key: false },
    { name: 'IsEnable', data_type: 'tinyint', default_value: null, is_nullable: true, is_primary_key: false, is_foreign_key: false },
  ]);
  assert.deepEqual(result.rows, [[1, 'BBM1', 1], [2, 'BBM2', 1]]);
});

test('normalizeResult — empty recordset — keeps the column descriptors', () => {
  const result = normalizeResult({
    columns: [[
      { index: 0, name: 'Id', nullable: false, type: { declaration: 'int' } },
      { index: 1, name: 'Name', nullable: true, type: { declaration: 'varchar' } },
    ]],
    recordset: [],
  }, 500, 0);
  assert.deepEqual(result.columns.map((column) => column.name), ['Id', 'Name']);
  assert.deepEqual(result.rows, []);
  assert.equal(result.row_count, 0);
});

test('assertReadOnlyQuery — SELECT — allows a single read statement', () => {
  assert.doesNotThrow(() => assertReadOnlyQuery('SELECT 1 AS value;'));
  assert.doesNotThrow(() => assertReadOnlyQuery('WITH ranked AS (SELECT 1 AS n) SELECT * FROM ranked;'));
  assert.doesNotThrow(() => assertReadOnlyQuery('-- comment\nSELECT 1; /* trailing */'));
});

test('assertReadOnlyQuery — quoted identifier — reads as a name, not as syntax', () => {
  assert.doesNotThrow(() => assertReadOnlyQuery('SELECT [Delete] FROM dbo.Users;'));
  assert.doesNotThrow(() => assertReadOnlyQuery('SELECT [a], [b] FROM dbo.Users;'));
  assert.doesNotThrow(() => assertReadOnlyQuery('SELECT [a;b] FROM dbo.Users;'));
  assert.doesNotThrow(() => assertReadOnlyQuery('SELECT [a--b] FROM dbo.Users;'));
  assert.doesNotThrow(() => assertReadOnlyQuery('SELECT [a]]b] FROM dbo.Users;'));
});

test('assertReadOnlyQuery — comment delimiter inside a quoted identifier — cannot hide a statement', () => {
  for (const sql of [
    'SELECT [a--] FROM dbo.Users; DELETE FROM dbo.Users;',
    'SELECT [a/*] FROM dbo.Users; DELETE FROM dbo.Users;',
    'SELECT [a]]--] FROM dbo.Users; DELETE FROM dbo.Users;',
  ]) {
    assert.throws(() => assertReadOnlyQuery(sql), /Read-only connections/);
  }
});

test('assertReadOnlyQuery — write statement — rejects with a read-only violation', () => {
  for (const sql of [
    'DROP TABLE dbo.Users;',
    'DELETE FROM dbo.Users;',
    'UPDATE dbo.Users SET Name = 1;',
    'INSERT INTO dbo.Users SELECT 1;',
    'SELECT 1; DROP TABLE dbo.Users;',
    'SELECT 1; SELECT 2;',
    'SELECT * INTO dbo.NewTable FROM dbo.Users;',
    "SELECT * FROM (SELECT * FROM OPENROWSET('SQLNCLI', 'Server=evil;', 'SELECT 1') AS r) AS x;",
    'USE Athena;',
  ]) {
    assert.throws(() => assertReadOnlyQuery(sql), /Read-only connections/);
  }
  assert.doesNotThrow(() => assertReadOnlyQuery('SELECT * FROM dbo.Users WHERE Name = \'x; DROP TABLE y\';'));
  assert.throws(() => assertReadOnlyQuery('WITH moved AS (DELETE FROM dbo.Users OUTPUT deleted.Id) SELECT * FROM moved;'), /Read-only connections reject/);
});

test('assertReadOnlyQuery — comment-masked write — rejects after stripping comments', () => {
  assert.throws(() => assertReadOnlyQuery('/* SELECT */ DELETE FROM dbo.Users;'), /Read-only connections reject/);
  assert.throws(() => assertReadOnlyQuery('-- SELECT only\nUPDATE dbo.Users SET Name = 2;'), /Read-only connections reject/);
  assert.throws(
    () => assertReadOnlyQuery('SELECT abc/*comment*/INTO dbo.NewTable FROM dbo.Users;'),
    /Read-only connections reject/,
  );
});

test('assertReadOnlyQuery — multiple statements — hints to split into separate execute_sql calls', () => {
  assert.throws(
    () => assertReadOnlyQuery('SELECT 1; SELECT 2;'),
    (error) => error.code === 'READ_ONLY_VIOLATION'
      && error.message.includes('Read-only connections accept a single read statement per call.')
      && error.message.includes('Split the SQL into separate execute_sql calls.'),
  );
});

test('DatabaseManager — getConnection — unknown name — lists available connection names', () => {
  const manager = managerWithConnections();
  assert.throws(
    () => manager.getConnection('missing'),
    (error) => error.code === 'CONNECTION_NOT_FOUND'
      && error.message === 'Unknown database connection "missing". Available connections: sqlserver_prod, mysql_local.',
  );
});

test('DatabaseManager — getConnection — database name — explains it is not a connection name', () => {
  const manager = managerWithConnections();
  for (const name of ['uranus', 'Uranus']) {
    assert.throws(
      () => manager.getConnection(name),
      (error) => error.code === 'CONNECTION_NOT_FOUND'
        && error.message.includes(`"${name}" is a configured database name, not a connection name.`)
        && error.message.includes('Available connections: sqlserver_prod, mysql_local.'),
      name,
    );
  }
});

test('DatabaseManager — getConnection — case variant of a connection name — suggests the exact name', () => {
  const manager = managerWithConnections();
  assert.throws(
    () => manager.getConnection('SQLSERVER_PROD'),
    (error) => error.code === 'CONNECTION_NOT_FOUND'
      && error.message.includes('Connection names are case-sensitive; did you mean "sqlserver_prod"?')
      && error.message.includes('Available connections: sqlserver_prod, mysql_local.'),
  );
});

test('DatabaseManager — listConnectionDetails — a failing connection keeps its entry and the call resolves', async () => {
  class MixedPool {
    constructor(config) {
      this.config = config;
    }

    async connect() {
      if (this.config.server === 'down-host') throw new Error('login failed for user "reader"');
      return this;
    }

    request() {
      return {
        query: async () => ({ recordset: [{ name: 'master' }, { name: 'Uranus' }] }),
      };
    }

    async close() {}
  }

  const healthy = fakeConfig().connections[0];
  const manager = new DatabaseManager(
    {
      connections: [
        { ...healthy, name: 'local' },
        { ...healthy, name: 'down', host: 'down-host', database: 'Uranus' },
      ],
    },
    { dialects: { mssql: createMssqlDialect({ driver: { ConnectionPool: MixedPool } }) } },
  );

  const details = await manager.listConnectionDetails();
  assert.equal(details.length, 2);
  assert.deepEqual(details[0], {
    name: 'local',
    db_type: 'mssql',
    database: 'master',
    read_only: true,
    available_databases: ['master', 'Uranus'],
  });
  assert.deepEqual(details[1], {
    name: 'down',
    db_type: 'mssql',
    database: 'Uranus',
    read_only: true,
    available_databases: [],
    error: 'Could not connect to database connection "down" using database "master": login failed for user "reader"',
  });
  await manager.close();
});

test('DatabaseManager — query — invalid column error — appends a describe_table/search_columns hint', async () => {
  const manager = managerWithQueryError("Invalid column name 'IsEnable'.");
  await assert.rejects(
    () => manager.query('local', 'SELECT IsEnable FROM dbo.Users'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message === "SQL query failed: Invalid column name 'IsEnable'. Use describe_table or search_columns to verify the column name for this connection and database.",
  );
  await manager.close();
});

test('DatabaseManager — query — invalid object error — appends a list_tables/get_schema_summary hint', async () => {
  const manager = managerWithQueryError("Invalid object name 'dbo.FACT_Approval'.");
  await assert.rejects(
    () => manager.query('local', 'SELECT * FROM dbo.FACT_Approval'),
    (error) => error.code === 'QUERY_FAILED'
      && error.message === "SQL query failed: Invalid object name 'dbo.FACT_Approval'. Use list_tables or get_schema_summary to verify the table or view name for this connection and database.",
  );
  await manager.close();
});

test('DatabaseManager — read-only connection — rejects writes before opening a pool', async () => {
  const calls = [];
  class FakePool {
    constructor(config) {
      this.config = config;
      this.connected = false;
    }

    async connect() {
      calls.push(['connect', this.config.database]);
      this.connected = true;
      return this;
    }

    request() {
      const request = new EventEmitter();
      request.query = (sql) => {
        calls.push(['query', sql]);
        request.emit('recordset', {
          value: { name: 'value', type: { declaration: 'int' }, nullable: false },
        });
        request.emit('row', { value: 1 });
        request.emit('done');
      };
      return request;
    }

    async close() {
      calls.push(['close']);
    }
  }

  const manager = new DatabaseManager(fakeConfig(), {
    dialects: { mssql: createMssqlDialect({ driver: { ConnectionPool: FakePool } }) },
  });

  assert.deepEqual(manager.listConnections(), [
    { name: 'local', db_type: 'mssql', database: 'master', read_only: true },
  ]);
  await assert.rejects(() => manager.query('local', 'DROP TABLE dbo.Users;'), /Read-only connections reject/);
  assert.deepEqual(calls, []);
  const result = await manager.query('local', 'SELECT 1', { rowLimit: 1 });
  assert.deepEqual(result.rows, [[1]]);
  assert.deepEqual(calls, [['connect', 'master'], ['query', 'SELECT 1']]);
  await manager.close();
  assert.deepEqual(calls.at(-1), ['close']);
});

test('DatabaseManager — streaming read — keeps the cap and counts every row', async () => {
  const seen = [];
  class StreamingPool {
    async connect() {
      return this;
    }

    request() {
      const request = new EventEmitter();
      request.query = (sql) => {
        seen.push(['query', sql]);
        request.emit('recordset', {
          id: { name: 'id', type: { declaration: 'int' }, nullable: false },
        });
        for (let row = 1; row <= 10; row += 1) {
          // A reader that ignored the cap would keep all ten of these objects alive.
          request.emit('row', { id: row, padding: 'x'.repeat(64) });
        }
        request.emit('done');
      };
      return request;
    }

    async close() {}
  }

  const manager = new DatabaseManager(fakeConfig(), {
    dialects: { mssql: createMssqlDialect({ driver: { ConnectionPool: StreamingPool } }) },
  });
  const result = await manager.query('local', 'SELECT id FROM dbo.t', { rowLimit: 3 });
  // The connection's max_row_limit is 2, so the cap is the clamp, not the request.
  assert.deepEqual(result.rows, [[1], [2]]);
  assert.equal(result.row_count, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.columns[0].is_nullable, false);
  assert.deepEqual(seen, [['query', 'SELECT id FROM dbo.t']]);
  await manager.close();
});
