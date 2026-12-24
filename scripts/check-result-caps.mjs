// Proves every tool result respects the connection's max_result_bytes. Rerun after the fix.
//
// A tool result that ignores the cap ships megabytes to the client: get_erd on a 128-table schema
// measured 539,646 bytes against a 262,144-byte cap. execute_sql was capped; the catalog tools were
// not, so this check drives each tool through a fake pool that returns more catalog rows than the
// cap allows and measures the text the client receives.
//
// Usage: node scripts/check-result-caps.mjs

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../src/database.js';
import { createMssqlDialect } from '../src/dialects/mssql.js';
import { WorkspaceStore } from '../src/workspace-store.js';
import { createDatabaseTools } from '../src/tools/database-tools.js';
import { createWorkspaceTools } from '../src/tools/workspace-tools.js';

// Small enough that every tool whose payload grows with schema size must hit it, so a regression
// cannot hide behind a fixture that happens to collapse to a few rows.
const CAP = 8 * 1024;
const OBJECTS = 400;
const COLUMNS_PER_OBJECT = 5;

const results = [];

function record(id, ok, detail) {
  results.push({ id, ok, detail });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}\n`);
}

function catalogRows() {
  const rows = [];
  for (let object = 0; object < OBJECTS; object += 1) {
    for (let column = 0; column < COLUMNS_PER_OBJECT; column += 1) {
      rows.push({
        schema_name: 'dbo',
        object_name: `TABLE_${String(object).padStart(3, '0')}`,
        object_type: 'USER_TABLE',
        column_name: `Column_${column}_With_A_Long_Descriptive_Name`,
        data_type: 'nvarchar',
        max_length: 256,
        is_nullable: true,
        default_definition: null,
        is_primary_key: column === 0,
        is_foreign_key: false,
        referenced_schema_name: null,
        referenced_object_name: null,
        referenced_column_name: null,
      });
    }
  }
  return rows;
}

function summaryRows() {
  return Array.from({ length: OBJECTS }, (_, object) => ({
    schema_name: 'dbo',
    object_name: `TABLE_${String(object).padStart(3, '0')}`,
    object_type: 'USER_TABLE',
    column_count: COLUMNS_PER_OBJECT,
  }));
}

function objectRows() {
  return Array.from({ length: OBJECTS }, (_, object) => ({
    schema_name: 'dbo',
    object_name: `TABLE_${String(object).padStart(3, '0')}`,
    object_type: 'USER_TABLE',
    row_estimate: 1000 + object,
    comment: `Comment for TABLE_${String(object).padStart(3, '0')}`,
  }));
}

function metadataColumns() {
  return Array.from({ length: 80 }, (_, index) => ({
    column_name: `Metadata_Column_${String(index).padStart(3, '0')}_With_A_Long_Descriptive_Name`,
    data_type: 'nvarchar',
    is_nullable: true,
    default_definition: null,
    is_identity: false,
    is_computed: false,
    is_primary_key: index === 0,
    comment: 'metadata comment',
  }));
}

function planXml() {
  const operations = Array.from({ length: 120 }, (_, index) =>
    `<RelOp NodeId="${index}" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="${index + 1}" EstimateIO="0.1" EstimateCPU="0.1" EstimatedTotalSubtreeCost="${(120 - index) / 100}" />`,
  ).join('');
  return `<ShowPlanXML><BatchSequence><Batch><Statements><StmtSimple StatementSubTreeCost="1.2"><QueryPlan>${operations}<Warnings NoJoinPredicate="true" /></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;
}

function fakeDatabase() {
  const rows = catalogRows();
  const summaries = summaryRows();
  const objects = objectRows();
  const metadataCols = metadataColumns();
  const explainXml = planXml();
  const names = Object.keys(rows[0]);
  const descriptors = names.map((name) => ({ name, nullable: true, type: { declaration: 'nvarchar' } }));
  const descriptorMap = Object.fromEntries(descriptors.map((descriptor) => [descriptor.name, descriptor]));
  const databaseNames = ['master', 'model', 'msdb', 'tempdb', 'Uranus'];
  const databaseDescriptors = [{ name: 'name', nullable: false, type: { declaration: 'nvarchar' } }];
  const databaseDescriptorMap = Object.fromEntries(databaseDescriptors.map((descriptor) => [descriptor.name, descriptor]));

  class FakeRequest extends EventEmitter {
    constructor() {
      super();
      this.stream = false;
      this.arrayRowMode = false;
      this.inputs = {};
    }

    input(name, value) {
      this.inputs[name] = value;
    }

    batch(text) {
      if (text === 'SET SHOWPLAN_XML ON' || text === 'SET SHOWPLAN_XML OFF') {
        return Promise.resolve({ recordset: [] });
      }
      return Promise.resolve({ recordset: [{ 'Microsoft.SQLServer.XEvent.xml': explainXml }] });
    }

    query(text) {
      // list_connections and list_databases read sys.databases; keep that realistic, or the pin
      // measures a payload no real server produces. get_schema_summary asks for one row per object
      // with a column count, not one row per column. include_metadata adds object metadata, and
      // describe_table's metadata path is a six-result-set batch.
      const isDatabases = /sys\.databases/i.test(text);
      const isSummary = /AS column_count/i.test(text);
      const isMetadata = /c\.is_identity/i.test(text);
      if (isMetadata) {
        return Promise.resolve({
          recordsets: [
            metadataCols,
            [],
            [],
            [],
            [],
            [{ table_name: 'TABLE_000', row_estimate: 42, comment: 'metadata table' }],
          ],
          recordset: metadataCols,
        });
      }
      const isObjects = /o\.type_desc AS object_type/i.test(text)
        && !/c\.name AS column_name/i.test(text);
      const selected = isDatabases
        ? databaseNames.map((name) => ({ name }))
        : isSummary
          ? summaries
          : isObjects
            ? objects
            : this.inputs.table
              ? rows.filter((row) => row.object_name === this.inputs.table)
              : rows;
      const topMatch = /TOP\s*\(\s*(@?[A-Za-z0-9_]+)\s*\)/i.exec(text);
      let top = null;
      if (topMatch) {
        const value = topMatch[1].startsWith('@')
          ? this.inputs[topMatch[1].slice(1)]
          : Number(topMatch[1]);
        if (Number.isInteger(value) && value > 0) top = value;
      }
      const kept = top ? selected.slice(0, top) : selected;
      const columns = isDatabases ? databaseDescriptors : descriptors;

      if (this.stream) {
        this.emit('recordset', isDatabases ? databaseDescriptorMap : descriptorMap);
        for (const row of kept) this.emit('row', row);
        this.emit('done', { output: {}, rowsAffected: kept.length });
        return undefined;
      }

      const recordset = this.arrayRowMode
        ? kept.map((row) => columns.map((column) => row[column.name]))
        : kept;
      const result = { recordsets: [recordset], recordset, output: {}, rowsAffected: kept.length };
      if (this.arrayRowMode) result.columns = [columns];
      return Promise.resolve(result);
    }
  }

  class FakePool {
    constructor(config) {
      this.config = config;
      this.connected = true;
    }

    async connect() {
      return this;
    }

    request() {
      return new FakeRequest();
    }

    async close() {}
  }

  return new DatabaseManager(
    {
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caps-')),
      connections: [{
        name: 'capped',
        db_type: 'mssql',
        host: '127.0.0.1',
        port: 1433,
        database: 'd',
        username: 'u',
        password: 'p',
        read_only: true,
        max_row_limit: 500,
        max_result_bytes: CAP,
        query_timeout_ms: 1000,
        connection_timeout_ms: 1000,
        options: { encrypt: false, trustServerCertificate: true },
      }],
    },
    { dialects: { mssql: createMssqlDialect({ driver: { ConnectionPool: FakePool } }) } },
  );
}

function bytesOf(result) {
  return result.content.reduce((total, block) => total + Buffer.byteLength(block.text ?? '', 'utf8'), 0);
}

const database = fakeDatabase();
const databaseTools = createDatabaseTools({ database });
const workspace = new WorkspaceStore(fs.mkdtempSync(path.join(os.tmpdir(), 'caps-ws-')));
const workspaceTools = createWorkspaceTools({ database, workspace });
const connection = 'capped';

const cases = [
  ['list_connections', () => databaseTools.list_connections()],
  ['list_databases', () => databaseTools.list_databases({ connection })],
  ['list_tables', () => databaseTools.list_tables({ connection, schema: 'dbo' })],
  ['list_tables include_metadata', () => databaseTools.list_tables({ connection, schema: 'dbo', include_metadata: true })],
  ['get_schema_summary', () => databaseTools.get_schema_summary({ connection, schema: 'dbo' })],
  ['get_erd', () => databaseTools.get_erd({ connection, schema: 'dbo' })],
  ['search_columns', () => databaseTools.search_columns({ connection, schema: 'dbo', pattern: 'Column' })],
  ['describe_table', () => databaseTools.describe_table({ connection, schema: 'dbo', table: 'TABLE_000' })],
  ['describe_table include_metadata', () => databaseTools.describe_table({ connection, schema: 'dbo', table: 'TABLE_000', include_metadata: true })],
  ['explain_query summary', () => databaseTools.explain_query({ connection, sql: 'SELECT 1 AS value', format: 'summary' })],
  ['execute_sql', () => databaseTools.execute_sql({ connection, sql: 'SELECT 1 AS value' })],
  ['open_table', () => workspaceTools.open_table({ connection, schema: 'dbo', table: 'TABLE_000' })],
];

for (const [name, call] of cases) {
  let result;
  try {
    result = await call();
  } catch (error) {
    record(`${name} result fits max_result_bytes`, false, { error: error.message });
    continue;
  }
  const bytes = bytesOf(result);
  const first = result.content[0]?.text ?? '';
  let parsed;
  let validJson = true;
  try {
    parsed = JSON.parse(first);
  } catch {
    validJson = false;
  }
  // A capped result must still carry data. A bare notice is a failure, not a cap: it would mean the
  // tool gave up instead of returning the largest prefix that fits.
  const carriesData = validJson && parsed !== null && !(parsed.truncated === true && parsed.max_bytes !== undefined);
  record(`${name} result fits max_result_bytes`, bytes <= CAP && validJson && carriesData, {
    bytes,
    cap: CAP,
    validJson,
    carriesData,
    truncated: parsed?.truncated,
    blocks: result.content.length,
  });
}

await database.close();

// explain_query raw is the one result that cannot keep a prefix: the handler fails closed with a
// bounded notice instead of shipping an oversized plan, so it is checked for the notice shape.
const rawExplain = await databaseTools.explain_query({
  connection,
  sql: 'SELECT 1 AS value',
  format: 'raw',
});
const rawBytes = bytesOf(rawExplain);
const rawText = rawExplain.content[0]?.text ?? '';
let rawParsed = null;
try {
  rawParsed = JSON.parse(rawText);
} catch {
  rawParsed = null;
}
record(
  'explain_query raw fails closed within max_result_bytes',
  rawBytes <= CAP &&
    rawParsed?.truncated === true &&
    rawParsed?.reason === 'result exceeds max_result_bytes' &&
    rawParsed?.max_bytes === CAP,
  { bytes: rawBytes, cap: CAP, truncated: rawParsed?.truncated, reason: rawParsed?.reason },
);

const failed = results.filter((entry) => !entry.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} checks pass\n`);
process.exitCode = failed.length === 0 ? 0 : 1;
