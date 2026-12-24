import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/index.js';
import { WorkspaceStore } from '../src/workspace-store.js';

function makeContext({ toolProfile } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-mcp-server-'));
  const fakeDatabase = {
    listConnectionDetails: async () => [{
      name: 'local',
      db_type: 'mssql',
      database: 'master',
      read_only: true,
      available_databases: ['master'],
    }],
    getConnection: () => ({ database: 'master', max_result_bytes: 262_144 }),
    listConnections: () => [{ name: 'local' }],
    query: async () => ({
      columns: [{ name: 'connection_test' }],
      row_count: 1,
      rows: [[1]],
      truncated: false,
    }),
    close: async () => {},
  };
  const context = createServer({
    ...(toolProfile ? { config: { dataDir: directory, toolProfile } } : {}),
    database: fakeDatabase,
    workspace: new WorkspaceStore(directory),
  });
  return { context, directory };
}

test('MCP server — initialize and tools/list — exposes all DB Atelier-compatible tools', async () => {
  const { context, directory } = makeContext();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([context.server.connect(serverTransport), clientTransport.start()]);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  const result = await client.listTools();
  const names = result.tools.map((tool) => tool.name).sort();
  // The description is the only place a client learns that execute_sql has two result shapes.
  const executeSql = result.tools.find((tool) => tool.name === 'execute_sql');
  assert.match(executeSql.description, /affected_rows/);
  assert.match(executeSql.description, /Read-only connections reject writes/);
  assert.deepEqual(names, [
    'describe_table',
    'execute_sql',
    'explain_query',
    'get_erd',
    'get_schema_summary',
    'list_connections',
    'list_databases',
    'list_tables',
    'manage_query_folders',
    'manage_query_tab',
    'manage_saved_queries',
    'open_table',
    'search_columns',
  ]);
  await client.close();
  await context.server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('MCP server — tools/list — states the one-statement-per-call rule in tool metadata', async () => {
  const { context, directory } = makeContext();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([context.server.connect(serverTransport), clientTransport.start()]);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  const result = await client.listTools();
  const executeSql = result.tools.find((tool) => tool.name === 'execute_sql');
  const manageQueryTab = result.tools.find((tool) => tool.name === 'manage_query_tab');
  assert.match(executeSql.description, /one SQL statement per call/i);
  assert.match(executeSql.description, /split multiple statements into separate execute_sql calls/i);
  assert.match(executeSql.inputSchema.properties.sql.description, /single SQL statement/i);
  assert.match(executeSql.inputSchema.properties.sql.description, /not a semicolon-separated batch/i);
  assert.match(manageQueryTab.description, /single-statement read-only guard/i);
  assert.match(
    manageQueryTab.inputSchema.properties.sql.description,
    /when execute is true it must be a single statement/i,
  );
  await client.close();
  await context.server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('MCP server — tools/list — marks discovery tools read-only and write-capable tools conservative', async () => {
  const { context, directory } = makeContext();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([context.server.connect(serverTransport), clientTransport.start()]);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  const result = await client.listTools();
  const readOnly = [
    'list_connections',
    'list_databases',
    'list_tables',
    'describe_table',
    'search_columns',
    'get_schema_summary',
    'get_erd',
    'open_table',
    'explain_query',
  ];
  const writable = ['execute_sql', 'manage_query_tab', 'manage_saved_queries', 'manage_query_folders'];
  for (const name of readOnly) {
    const tool = result.tools.find((entry) => entry.name === name);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }, name);
  }
  for (const name of writable) {
    const tool = result.tools.find((entry) => entry.name === name);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    }, name);
  }
  assert.equal(result.tools.some((tool) => 'outputSchema' in tool), false);
  await client.close();
  await context.server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('MCP server — core tool profile — omits the workspace management tools and keeps open_table', async () => {
  const { context, directory } = makeContext({ toolProfile: 'core' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([context.server.connect(serverTransport), clientTransport.start()]);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  const result = await client.listTools();
  const names = result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'describe_table',
    'execute_sql',
    'explain_query',
    'get_erd',
    'get_schema_summary',
    'list_connections',
    'list_databases',
    'list_tables',
    'open_table',
    'search_columns',
  ]);
  await client.close();
  await context.server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('MCP server — list_connections — returns JSON text compatible with DB Atelier', async () => {
  const { context, directory } = makeContext();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([context.server.connect(serverTransport), clientTransport.start()]);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  const result = await client.callTool({ name: 'list_connections', arguments: {} });
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), [{
    name: 'local',
    db_type: 'mssql',
    database: 'master',
    read_only: true,
    available_databases: ['master'],
  }]);
  await client.close();
  await context.server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});
