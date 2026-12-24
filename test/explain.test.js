import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseManager } from '../src/database.js';
import { createMssqlDialect } from '../src/dialects/mssql.js';
import { createMysqlDialect } from '../src/dialects/mysql.js';
import { createDatabaseTools } from '../src/tools/database-tools.js';

const PLAN_XML = `<?xml version="1.0" encoding="utf-16"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan">
  <BatchSequence><Batch><Statements><StmtSimple StatementSubTreeCost="1.25">
    <QueryPlan>
      <MissingIndexes>
        <MissingIndexGroup Impact="95.5">
          <MissingIndex Database="[Uranus]" Schema="[dbo]" Table="[Orders]">
            <ColumnGroup Usage="EQUALITY"><Column Name="[UserId]" ColumnId="2" /></ColumnGroup>
            <ColumnGroup Usage="INCLUDE"><Column Name="[Total]" ColumnId="3" /></ColumnGroup>
          </MissingIndex>
        </MissingIndexGroup>
      </MissingIndexes>
      <RelOp NodeId="0" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="1000" EstimateIO="0.8" EstimateCPU="0.2" EstimatedTotalSubtreeCost="1.25" />
      <RelOp NodeId="1" PhysicalOp="Sort" LogicalOp="Sort" EstimateRows="1000" EstimateIO="0.1" EstimateCPU="0.1" EstimatedTotalSubtreeCost="0.9" />
      <RelOp NodeId="2" PhysicalOp="Hash Match" LogicalOp="Inner Join" EstimateRows="100" EstimateIO="0.2" EstimateCPU="0.1" EstimatedTotalSubtreeCost="0.7" />
      <RelOp NodeId="3" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="10" EstimateIO="0.1" EstimateCPU="0.1" EstimatedTotalSubtreeCost="0.5" />
      <RelOp NodeId="4" PhysicalOp="Filter" LogicalOp="Filter" EstimateRows="10" EstimateIO="0" EstimateCPU="0.05" EstimatedTotalSubtreeCost="0.3" />
      <RelOp NodeId="5" PhysicalOp="Constant Scan" LogicalOp="Constant Scan" EstimateRows="1" EstimateIO="0" EstimateCPU="0.01" EstimatedTotalSubtreeCost="0.1" />
      <RelOp NodeId="6" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="1" EstimateIO="0" EstimateCPU="0.01" EstimatedTotalSubtreeCost="0.05" />
      <Warnings NoJoinPredicate="true" />
    </QueryPlan>
  </StmtSimple></Statements></Batch></BatchSequence>
</ShowPlanXML>`;

function mssqlExplainDatabase({
  xml = PLAN_XML,
  batchError,
  showplanOnError,
  maxResultBytes = 262_144,
  readOnly = true,
} = {}) {
  const batches = [];
  const poolConfigs = [];
  const state = { closed: 0 };
  class FakePool {
    constructor(config) {
      this.config = config;
      this.connected = false;
      poolConfigs.push(config);
    }

    async connect() {
      this.connected = true;
      return this;
    }

    request() {
      const request = {
        timeout: undefined,
        batch: async (text) => {
          batches.push({ text, timeout: request.timeout });
          if (text === 'SET SHOWPLAN_XML ON') {
            if (showplanOnError) throw new Error(showplanOnError);
            return { recordset: [] };
          }
          if (text === 'SET SHOWPLAN_XML OFF') return { recordset: [] };
          if (batchError) throw new Error(batchError);
          return { recordset: [{ 'Microsoft.SQLServer.XEvent.xml': xml }] };
        },
      };
      return request;
    }

    async close() {
      state.closed += 1;
    }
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
        read_only: readOnly,
        max_row_limit: 500,
        max_result_bytes: maxResultBytes,
        query_timeout_ms: 5000,
        connection_timeout_ms: 1000,
        options: { encrypt: false, trustServerCertificate: true },
      }],
    },
    { dialects: { mssql: createMssqlDialect({ driver: { ConnectionPool: FakePool } }) } },
  );
  database.batches = batches;
  database.poolConfigs = poolConfigs;
  database.state = state;
  return database;
}

function mysqlExplainDatabase({
  rows = [{ id: 1, select_type: 'SIMPLE', table: 'departments', type: 'ALL', rows: 4 }],
  explainError,
  maxResultBytes = 262_144,
  readOnly = false,
} = {}) {
  const calls = [];
  class FakePool {
    async query(options) {
      if (typeof options === 'string') {
        calls.push({ ready: options });
        return [[{ ping: 1 }], []];
      }
      calls.push({ sql: options.sql, values: options.values, timeout: options.timeout });
      if (explainError) throw new Error(explainError);
      return [rows, []];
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
        read_only: readOnly,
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

test('mssql explain_query — summary — parses cost, top five operations, missing indexes, warnings', async () => {
  const database = mssqlExplainDatabase();
  const result = await database.explainQuery('local', 'SELECT * FROM dbo.Orders WHERE UserId = 1');
  assert.equal(result.dialect, 'mssql');
  assert.equal(result.format, 'summary');
  assert.equal(result.estimated_cost, 1.25);
  assert.equal(result.top_operations.length, 5);
  assert.deepEqual(
    result.top_operations.map((operation) => operation.physical_op),
    ['Clustered Index Scan', 'Sort', 'Hash Match', 'Index Seek', 'Filter'],
  );
  assert.deepEqual(result.missing_indexes, [{
    impact: 95.5,
    database: '[Uranus]',
    schema: '[dbo]',
    table: '[Orders]',
    columns: [
      { usage: 'EQUALITY', name: '[UserId]' },
      { usage: 'INCLUDE', name: '[Total]' },
    ],
  }]);
  assert.deepEqual(result.warnings, ['NoJoinPredicate="true"']);
  assert.deepEqual(database.batches.map((batch) => batch.text), [
    'SET SHOWPLAN_XML ON',
    'SELECT * FROM dbo.Orders WHERE UserId = 1',
    'SET SHOWPLAN_XML OFF',
  ]);
  assert.equal(database.poolConfigs.length, 1);
  assert.equal(database.poolConfigs[0].pool.max, 1);
  assert.equal(database.state.closed, 1);
  await database.close();
});

test('mssql explain_query — raw — returns the plan XML and the handler fails closed over the cap', async () => {
  const database = mssqlExplainDatabase({ maxResultBytes: 400 });
  const raw = await database.explainQuery('local', 'SELECT * FROM dbo.Orders', { format: 'raw' });
  assert.equal(raw.format, 'raw');
  assert.equal(raw.plan_xml, PLAN_XML);
  assert.equal(raw.plan_bytes, Buffer.byteLength(PLAN_XML, 'utf8'));
  const tools = createDatabaseTools({ database });
  const result = await tools.explain_query({
    connection: 'local',
    sql: 'SELECT * FROM dbo.Orders',
    format: 'raw',
  });
  const text = result.content[0].text;
  const parsed = JSON.parse(text);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.reason, 'result exceeds max_result_bytes');
  assert.equal(parsed.max_bytes, 400);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 400);
  await database.close();
});

test('mssql explain_query — write on a writable connection — refuses before opening a plan session', async () => {
  const database = mssqlExplainDatabase({ readOnly: false });
  await assert.rejects(
    () => database.explainQuery('local', 'UPDATE dbo.Users SET Name = 1'),
    (error) => error.code === 'READ_ONLY_VIOLATION',
  );
  assert.equal(database.poolConfigs.length, 0);
  assert.equal(database.batches.length, 0);
  await database.close();
});

test('mssql explain_query — permission error — appends the SHOWPLAN grant hint and still runs OFF', async () => {
  const database = mssqlExplainDatabase({
    batchError: "SHOWPLAN permission denied in database 'Uranus'.",
  });
  await assert.rejects(
    () => database.explainQuery('local', 'SELECT * FROM dbo.Orders'),
    (error) => error.code === 'EXPLAIN_FAILED'
      && error.message.includes("Could not explain query: SHOWPLAN permission denied in database 'Uranus'.")
      && error.message.includes('Grant SHOWPLAN on the database to this login, or use a login with SHOWPLAN permission.'),
  );
  assert.deepEqual(database.batches.map((batch) => batch.text), [
    'SET SHOWPLAN_XML ON',
    'SELECT * FROM dbo.Orders',
    'SET SHOWPLAN_XML OFF',
  ]);
  assert.equal(database.state.closed, 1);
  await database.close();
});

test('mssql explain_query — SET ON failure — still attempts OFF cleanup and closes the plan pool', async () => {
  const database = mssqlExplainDatabase({
    showplanOnError: "SHOWPLAN permission denied in database 'Uranus'.",
  });
  await assert.rejects(
    () => database.explainQuery('local', 'SELECT * FROM dbo.Orders'),
    (error) => error.code === 'EXPLAIN_FAILED'
      && error.message.includes('Grant SHOWPLAN on the database to this login'),
  );
  assert.deepEqual(database.batches.map((batch) => batch.text), [
    'SET SHOWPLAN_XML ON',
    'SET SHOWPLAN_XML OFF',
  ]);
  assert.equal(database.state.closed, 1);
  await database.close();
});

test('mysql explain_query — runs EXPLAIN on the pooled connection and returns operations', async () => {
  const rows = [{ id: 1, select_type: 'SIMPLE', table: 'departments', type: 'ALL', rows: 4 }];
  const database = mysqlExplainDatabase({ rows });
  const result = await database.explainQuery('laragon', 'SELECT * FROM departments');
  assert.deepEqual(result, { dialect: 'mysql', format: 'summary', operations: rows });
  assert.deepEqual(database.calls, [
    { ready: 'SELECT 1' },
    { sql: 'EXPLAIN SELECT * FROM departments', values: undefined, timeout: 1000 },
  ]);
  await database.close();
});

test('mysql explain_query — write on a writable connection — refuses before opening a pool', async () => {
  const database = mysqlExplainDatabase({ readOnly: false });
  await assert.rejects(
    () => database.explainQuery('laragon', 'DELETE FROM departments'),
    (error) => error.code === 'READ_ONLY_VIOLATION',
  );
  assert.deepEqual(database.calls, []);
  await database.close();
});

test('mysql explain_query — driver error — wraps as EXPLAIN_FAILED without a SHOWPLAN hint', async () => {
  const database = mysqlExplainDatabase({ explainError: 'You have an error in your SQL syntax' });
  await assert.rejects(
    () => database.explainQuery('laragon', 'SELECT * FROM missing'),
    (error) => error.code === 'EXPLAIN_FAILED'
      && error.message === 'Could not explain query: You have an error in your SQL syntax.'
      && !error.message.includes('SHOWPLAN'),
  );
  await database.close();
});
