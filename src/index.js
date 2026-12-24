#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { pathToFileURL } from 'node:url';

import { loadConfig } from './config.js';
import { DatabaseManager } from './database.js';
import { errorMessage } from './errors.js';
import { WorkspaceStore } from './workspace-store.js';
import { createDatabaseTools } from './tools/database-tools.js';
import { createWorkspaceTools } from './tools/workspace-tools.js';
import { databaseToolSchemas, workspaceToolSchemas } from './tools/schemas.js';

const SERVER_INFO = {
  name: 'sql-mcp',
  version: '0.1.0',
};

function logError(message, error) {
  process.stderr.write(`[sql-mcp] ${message}: ${errorMessage(error)}\n`);
}

const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

// execute_sql can write on read_only:false connections, and the workspace tools can mutate local
// state and execute SQL. Static annotations cannot say "depends on connection", so they stay
// conservative.
const CONDITIONALLY_WRITABLE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
});

const toolAnnotations = {
  list_connections: READ_ONLY,
  list_databases: READ_ONLY,
  list_tables: READ_ONLY,
  describe_table: READ_ONLY,
  execute_sql: CONDITIONALLY_WRITABLE,
  explain_query: READ_ONLY,
  search_columns: READ_ONLY,
  get_schema_summary: READ_ONLY,
  get_erd: READ_ONLY,
  manage_query_tab: CONDITIONALLY_WRITABLE,
  manage_saved_queries: CONDITIONALLY_WRITABLE,
  manage_query_folders: CONDITIONALLY_WRITABLE,
  open_table: READ_ONLY,
};

function registerTools(server, handlers) {
  for (const [name, handler] of Object.entries(handlers)) {
    server.registerTool(
      name,
      {
        description: toolDescriptions[name],
        inputSchema: schemasForTool(name),
        annotations: toolAnnotations[name],
      },
      async (args) => {
        try {
          return await handler(args);
        } catch (error) {
          logError(`Tool ${name} failed`, error);
          return {
            isError: true,
            content: [{ type: 'text', text: `Tool ${name} failed: ${errorMessage(error)}` }],
          };
        }
      },
    );
  }
}

function schemasForTool(name) {
  const shape = databaseToolSchemas[name] || workspaceToolSchemas[name];
  if (!shape) throw new Error(`No schema registered for tool ${name}.`);
  return shape;
}

const toolDescriptions = {
  list_connections: 'List all configured database connections with their available databases.',
  list_databases: 'List all databases available on a connection.',
  list_tables: 'List all tables and views in a schema. Set include_metadata true for row estimates and table comments.',
  describe_table: 'Get detailed column info: names, types, nullability, primary keys, foreign keys, defaults. Set include_metadata true for indexes, constraints, identity/computed columns, comments, and row estimates.',
  execute_sql:
    'Execute one SQL statement per call; split multiple statements into separate execute_sql calls. A read returns columns and rows as JSON with a bounded row limit; a write on a writable connection returns affected_rows, insert_id, and info. Read-only connections reject writes before they reach the server.',
  explain_query: 'Return a read-only execution plan for one SQL statement without executing it. summary returns a bounded cost and operation summary; raw returns the engine plan.',
  search_columns: 'Search for columns across all tables in a schema by name pattern.',
  get_schema_summary: 'Get a lightweight overview of all tables and views in a schema.',
  get_erd: 'Get tables, columns, and foreign-key relationships for a schema.',
  manage_query_tab: 'Create, open, update, or close a persisted query tab. When execute is true, the SQL runs through the same single-statement read-only guard as execute_sql.',
  manage_saved_queries: 'Create, list, get, update, or delete persisted saved SQL queries.',
  manage_query_folders: 'List, create, rename, or delete persisted saved-query folders.',
  open_table: 'Return a bounded table preview for a table or view.',
};

const CORE_EXCLUDED_TOOLS = new Set([
  'manage_query_tab',
  'manage_saved_queries',
  'manage_query_folders',
]);

export function createServer({ config, database, workspace } = {}) {
  const resolvedConfig = config || (database && workspace ? { dataDir: process.cwd() } : loadConfig());
  const toolProfile = resolvedConfig.toolProfile || 'full';
  const databaseManager = database || new DatabaseManager(resolvedConfig);
  const workspaceStore = workspace || new WorkspaceStore(resolvedConfig.dataDir);
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {} } });
  const allHandlers = {
    ...createDatabaseTools({ database: databaseManager }),
    ...createWorkspaceTools({ database: databaseManager, workspace: workspaceStore }),
  };
  const handlers = toolProfile === 'core'
    ? Object.fromEntries(
      Object.entries(allHandlers).filter(([name]) => !CORE_EXCLUDED_TOOLS.has(name)),
    )
    : allHandlers;
  registerTools(server, handlers);
  return { server, database: databaseManager, workspace: workspaceStore };
}

export async function start() {
  const context = createServer();
  const transport = new StdioServerTransport();
  transport.onerror = (error) => logError('stdio transport failed', error);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await context.server.close();
    await context.database.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  // Clients signal completion by closing stdin; otherwise the process waits out the pool idle timeout.
  process.stdin.once('end', shutdown);
  await context.server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error) => {
    logError('Server startup failed', error);
    process.exitCode = 1;
  });
}

export { toolDescriptions };
