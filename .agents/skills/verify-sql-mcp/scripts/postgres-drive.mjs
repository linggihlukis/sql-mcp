// postgres-drive.mjs — one serialized drive of the sql-mcp stdio server against PostgreSQL.
//
// What "done" requires, and where each piece is proven:
//   1. one MCP client session: initialize + tools/list .......... session A (raw JSON-RPC frames)
//   2. one read tool, row shape and values ...................... session A, re-proven by session B
//      against a second independent session .................... session B (SDK client, new process)
//                                                                plus a direct pg connection
//   3. every write form is refused .............................. MCP guard rejects (A), and
//      the driver is never reached ............................. the doctor counted zero statements
//   4. the data did not move ................................... bounded fingerprint before and after
//
// Safety rules this file enforces, not merely documents:
//   * It refuses to run unless postgres-doctor.mjs proved a read-only login for the same config hash.
//   * Every write probe is refused before the driver; the doctor proved the login has no write or
//     create privilege as a second layer.
//   * No BEGIN/COMMIT, no DDL, no DELETE/TRUNCATE/DROP on user objects outside the refusal path.
//   * One process at a time; drives are serialized.
//   * Evidence is written outside the repository and the password is redacted in every artifact.
//
// Usage:
//   node .agents/skills/verify-sql-mcp/scripts/postgres-drive.mjs [--run <doctor run dir>]

import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_PATH,
  POSTGRES_CONNECTION_NAME,
  POSTGRES_READ_ROW_LIMIT,
  RawSession,
  configHash,
  createReport,
  discoverPostgresReadTarget,
  listPayload,
  makeRedactor,
  parseArgs,
  parseToolJson,
  postgresCatalogColumns,
  postgresDirectQuery,
  postgresFingerprint,
  postgresObjectCount,
  postgresPreviewSql,
  postgresWriteProbes,
  printChecks,
  resolvePostgresConnection,
  resolveRunDir,
  sdkSession,
  toolText,
  withPostgresDirect,
  writeJson,
} from './postgres-lib.mjs';

function canonicalRows(rows) {
  return (rows ?? []).map((row) => JSON.stringify(row)).sort();
}

function scopeAudit(runDir, redact, connection, target) {
  const callsAudited = [];
  const violations = [];
  const sessions = new Set();
  for (const name of fs.readdirSync(runDir)) {
    if (!name.startsWith('frames-') || !name.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(runDir, name), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame?.direction !== 'out' || frame?.payload?.method !== 'tools/call') continue;
      const { name: toolName, arguments: toolArgs } = frame.payload.params ?? {};
      const connectionArg = toolArgs?.connection;
      sessions.add(frame.session);
      callsAudited.push({
        session: frame.session,
        tool: toolName,
        connection: connectionArg ?? null,
        database: toolArgs?.database ?? null,
        schema: toolArgs?.schema ?? null,
      });
      if (connectionArg !== undefined && connectionArg !== null && connectionArg !== connection.name) {
        violations.push({ tool: toolName, reason: 'connection', value: connectionArg });
      }
      if (
        toolArgs?.database !== undefined
        && toolArgs?.database !== null
        && toolArgs.database !== connection.database
      ) {
        violations.push({ tool: toolName, reason: 'database', value: toolArgs.database });
      }
      if (
        toolArgs?.schema !== undefined
        && toolArgs?.schema !== null
        && toolArgs.schema !== target.schema
      ) {
        violations.push({ tool: toolName, reason: 'schema', value: toolArgs.schema });
      }
    }
  }
  return {
    expected: {
      connection: connection.name,
      database: connection.database,
      schema: target.schema,
    },
    callsAudited: callsAudited.length,
    sessions: [...sessions].sort(),
    toolsCalled: [...new Set(callsAudited.map((call) => call.tool))].sort(),
    violations,
    detail: redact(JSON.stringify(callsAudited)),
  };
}

function canonicalColumns(columns) {
  return (columns ?? []).map((column) => column?.name).filter(Boolean);
}

function basicColumnShape(columns) {
  return (columns ?? []).map((column) => ({
    name: column.name,
    type: String(column.type ?? '').toLowerCase(),
    nullable: Boolean(column.nullable),
    primary_key: Boolean(column.primary_key),
  }));
}

function directColumnShape(columns) {
  return (columns ?? []).map((column) => ({
    name: column.name,
    type: String(column.data_type ?? '').toLowerCase(),
    nullable: Boolean(column.nullable),
    primary_key: Boolean(column.primary_key),
  }));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runDir = resolveRunDir(args.run);
  const report = createReport();

  let connection;
  try {
    connection = resolvePostgresConnection();
  } catch (error) {
    process.stdout.write(`BLOCKED  preconditions.connection ${error.message}\n`);
    process.stdout.write('\nBLOCKED: no PostgreSQL connection to drive.\n');
    process.exitCode = 2;
    return;
  }
  const redact = makeRedactor([connection.password]);
  const results = {
    runDir,
    startedAt: new Date().toISOString(),
    db_type: 'postgres',
    connection: {
      name: connection.name,
      host: connection.host,
      port: connection.port,
      database: connection.database,
    },
  };
  const sessions = [];

  const doctorPath = path.join(runDir, 'postgres-doctor.json');
  if (!fs.existsSync(doctorPath)) {
    process.stdout.write(`FAIL  preconditions.doctor-missing ${doctorPath}\n`);
    process.exitCode = 2;
    return;
  }
  let doctor;
  try {
    doctor = JSON.parse(fs.readFileSync(doctorPath, 'utf8'));
  } catch (error) {
    process.stdout.write(`FAIL  preconditions.doctor-unreadable ${error.message}\n`);
    process.exitCode = 2;
    return;
  }

  report.check(
    'preconditions.doctor-passed',
    doctor.readOnly === true && doctor.verdict === 'pass',
    {
      readOnly: doctor.readOnly,
      verdict: doctor.verdict,
      failedChecks: doctor.checks?.filter((entry) => entry.ok === false).map((entry) => entry.id),
    },
  );
  report.check('preconditions.config-unchanged', doctor.configHash === configHash(), {
    doctor: doctor.configHash,
    now: configHash(),
  });
  report.check(
    'preconditions.connection',
    connection.name === POSTGRES_CONNECTION_NAME
      && doctor.connection?.name === connection.name,
    {
      expected: POSTGRES_CONNECTION_NAME,
      configured: connection.name,
      proof: doctor.connection?.name,
    },
  );
  report.check(
    'preconditions.doctor-target',
    typeof doctor.target?.schema === 'string' && typeof doctor.target?.table === 'string',
    doctor.target ? { schema: doctor.target.schema, table: doctor.target.table } : null,
  );
  if (report.failed.length > 0) {
    writeJson(runDir, 'postgres-drive.json', {
      ...results,
      verdict: 'blocked',
      checks: report.checks,
    });
    printChecks(report);
    process.stdout.write('\nBLOCKED: the PostgreSQL doctor did not pass for this config. Not driving.\n');
    process.exitCode = 2;
    return;
  }

  let target;
  try {
    target = await withPostgresDirect(async ({ pool }) =>
      discoverPostgresReadTarget(pool, {
        schema: doctor.target.schema,
        table: doctor.target.table,
      }),
    );
  } catch (error) {
    report.check('preconditions.target-reachable', false, { error: error.message });
    writeJson(runDir, 'postgres-drive.json', {
      ...results,
      verdict: 'blocked',
      checks: report.checks,
    });
    printChecks(report);
    process.stdout.write(`\nBLOCKED: cannot re-resolve the doctor's target: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  report.check(
    'preconditions.target-matches-doctor',
    target.schema === doctor.target.schema
      && target.table === doctor.target.table
      && JSON.stringify(target.columns.map((column) => column.name))
        === JSON.stringify((doctor.target.columns ?? []).map((column) => column.name)),
    {
      doctor: {
        schema: doctor.target.schema,
        table: doctor.target.table,
        columns: canonicalColumns(doctor.target.columns),
      },
      now: {
        schema: target.schema,
        table: target.table,
        columns: target.columns.map((column) => column.name),
      },
    },
  );
  if (report.failed.length > 0) {
    writeJson(runDir, 'postgres-drive.json', {
      ...results,
      verdict: 'blocked',
      checks: report.checks,
    });
    printChecks(report);
    process.stdout.write('\nBLOCKED: the read target changed since the doctor ran. Not driving.\n');
    process.exitCode = 2;
    return;
  }

  const before = await withPostgresDirect(async ({ pool }) => ({
    fingerprint: await postgresFingerprint(pool, target),
    objects: await postgresObjectCount(pool, target.schema),
    read: await postgresDirectQuery(pool, target.read_sql),
    columns: await postgresCatalogColumns(pool, target),
    preview: await postgresDirectQuery(pool, postgresPreviewSql(target)),
  }));
  results.target = {
    schema: target.schema,
    table: target.table,
    object_type: target.object_type,
    read_columns: target.read_columns,
    read_sql: target.read_sql,
  };
  results.before = before;
  report.check(
    'preconditions.state-matches-doctor',
    JSON.stringify(doctor.baseline?.fingerprint) === JSON.stringify(before.fingerprint)
      && doctor.baseline?.objectCount === before.objects,
    {
      fingerprint: {
        doctor: doctor.baseline?.fingerprint,
        now: before.fingerprint,
      },
      objectCount: {
        doctor: doctor.baseline?.objectCount,
        now: before.objects,
      },
    },
  );

  const directRows = canonicalRows(before.read.rows);
  const directColumns = canonicalColumns(before.read.columns);
  const directTypes = before.read.columns.map((column) => String(column.data_type));
  const directCatalog = directColumnShape(before.columns);

  try {
    // ---------------------------------------------------------------- session A (raw frames)
    const sessionA = new RawSession({ label: 'A-raw', runDir, redact });
    sessions.push(sessionA);
    await sessionA.start();
    results.sessionA = { pid: sessionA.pid, frames: path.basename(sessionA.framesPath) };
    const callA = async (name, toolArgs) => {
      const response = await sessionA.request('tools/call', { name, arguments: toolArgs });
      return {
        response,
        value: parseToolJson(response.result),
        text: toolText(response.result) ?? '',
        isError: response.result?.isError === true,
      };
    };

    const initA = await sessionA.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'verify-raw-postgres', version: '1.0.0' },
    });
    results.initialize = initA.result;
    report.check('mcp.initialize', initA.result?.serverInfo?.name === 'sql-mcp', initA.result);
    sessionA.notify('notifications/initialized', {});

    const listA = await sessionA.request('tools/list', {});
    const toolNames = (listA.result?.tools ?? []).map((tool) => tool.name).sort();
    results.tools = toolNames;
    const expectedTools = [
      'execute_sql',
      'explain_query',
      'list_connections',
      'list_databases',
      'list_tables',
      'describe_table',
      'search_columns',
      'get_schema_summary',
      'get_erd',
      'open_table',
      'manage_saved_queries',
      'manage_query_folders',
      'manage_query_tab',
    ].sort();
    report.check('mcp.tools-list', toolNames.length === 13, { count: toolNames.length, tools: toolNames });
    report.check(
      'mcp.tools-list-expected',
      expectedTools.every((name) => toolNames.includes(name)),
      toolNames,
    );

    // ---------------------------------------------------------------- the read journey
    const readA = await callA('execute_sql', {
      connection: connection.name,
      database: connection.database,
      row_limit: POSTGRES_READ_ROW_LIMIT,
      sql: target.read_sql,
    });
    results.readSessionA = readA.value;
    report.check('read.sessionA-not-error', !readA.isError, readA.text);
    report.check(
      'read.sessionA-columns-match-direct',
      JSON.stringify(canonicalColumns(readA.value?.columns)) === JSON.stringify(directColumns),
      { mcp: canonicalColumns(readA.value?.columns), direct: directColumns },
    );
    report.check(
      'read.sessionA-types-match-direct',
      JSON.stringify((readA.value?.columns ?? []).map((column) => String(column.data_type)))
        === JSON.stringify(directTypes),
      {
        mcp: (readA.value?.columns ?? []).map((column) => column.data_type),
        direct: directTypes,
      },
    );
    report.check(
      'read.sessionA-rows-match-direct',
      JSON.stringify(canonicalRows(readA.value?.rows)) === JSON.stringify(directRows),
      { mcp_rows: readA.value?.rows?.length, direct_rows: before.read.rows.length },
    );
    report.check('read.sessionA-truncated-is-boolean', typeof readA.value?.truncated === 'boolean', {
      truncated: readA.value?.truncated,
    });
    report.check(
      'read.sessionA-row-limit-honoured',
      (readA.value?.rows?.length ?? 0) <= POSTGRES_READ_ROW_LIMIT,
      { returned: readA.value?.rows?.length, asked: POSTGRES_READ_ROW_LIMIT },
    );

    // ---------------------------------------------------------------- explain_query
    const explained = await callA('explain_query', {
      connection: connection.name,
      database: connection.database,
      sql: target.read_sql,
    });
    results.explainQuery = explained.value;
    report.check('explain.summary-not-error', !explained.isError, explained.text);
    report.check(
      'explain.summary-postgres-shape',
      explained.value?.dialect === 'postgres'
        && explained.value?.format === 'summary'
        && Array.isArray(explained.value?.top_operations)
        && explained.value.top_operations.length > 0,
      {
        dialect: explained.value?.dialect,
        format: explained.value?.format,
        operations: explained.value?.top_operations?.length,
        planning_time_ms: explained.value?.planning_time_ms,
      },
    );
    if ('planning_time_ms' in (explained.value ?? {})) {
      report.check(
        'explain.summary-planning-time-number',
        typeof explained.value.planning_time_ms === 'number',
        { planning_time_ms: explained.value.planning_time_ms },
      );
    }
    const explainedRaw = await callA('explain_query', {
      connection: connection.name,
      database: connection.database,
      format: 'raw',
      sql: target.read_sql,
    });
    results.explainQueryRaw = {
      dialect: explainedRaw.value?.dialect,
      format: explainedRaw.value?.format,
      plan_bytes: explainedRaw.value?.plan_bytes,
    };
    report.check('explain.raw-not-error', !explainedRaw.isError, explainedRaw.text);
    report.check(
      'explain.raw-postgres-shape',
      explainedRaw.value?.dialect === 'postgres'
        && explainedRaw.value?.format === 'raw'
        && Array.isArray(explainedRaw.value?.plan)
        && typeof explainedRaw.value?.plan_bytes === 'number',
      results.explainQueryRaw,
    );
    const explainWrite = await callA('explain_query', {
      connection: connection.name,
      database: connection.database,
      sql: postgresWriteProbes(target).find((probe) => probe.id === 'update').sql,
    });
    report.check(
      'explain.write-probe-refused',
      explainWrite.isError && /Read-only connections/.test(explainWrite.text),
      explainWrite.text.slice(0, 240),
    );

    // ---------------------------------------------------------------- schema metadata
    results.schema = {};

    const connections = await callA('list_connections', {});
    results.schema.list_connections = connections.value;
    report.check('schema.list-connections-not-error', !connections.isError, connections.text);
    const connectionList = listPayload(connections.value, 'connections');
    const selected = connectionList.items.find((entry) => entry?.name === connection.name);
    report.check('schema.list-connections-has-selected', Boolean(selected), {
      expected: connection.name,
      names: connectionList.items.map((entry) => entry?.name),
    });
    report.check(
      'schema.list-connections-reports-postgres',
      selected?.db_type === 'postgres'
        && selected?.database === connection.database
        && Array.isArray(selected?.available_databases)
        && selected.available_databases.includes(connection.database),
      selected,
    );

    const databases = await callA('list_databases', { connection: connection.name });
    results.schema.list_databases = databases.value;
    report.check('schema.list-databases-not-error', !databases.isError, databases.text);
    report.check(
      'schema.list-databases-shape',
      databases.value?.current === connection.database
        && Array.isArray(databases.value?.databases)
        && databases.value.databases.includes(connection.database),
      { current: databases.value?.current, count: databases.value?.databases?.length },
    );

    const tables = await callA('list_tables', {
      connection: connection.name,
      database: connection.database,
      schema: target.schema,
    });
    const tableList = listPayload(tables.value, 'items');
    results.schema.list_tables = {
      total: tableList.total,
      returned: tableList.items.length,
      truncated: tableList.truncated,
    };
    report.check('schema.list-tables-not-error', !tables.isError, tables.text);
    report.check(
      'schema.list-tables-matches-direct-count',
      tableList.total === before.objects,
      { mcp: tableList.total, direct: before.objects, truncated: tableList.truncated },
    );
    const targetTable = tableList.items.find((entry) => entry?.name === target.table);
    const expectedTableType = target.object_type === 'VIEW' ? 'view' : 'table';
    report.check('schema.list-tables-has-target', Boolean(targetTable), {
      expected: target.table,
      type: targetTable?.type,
    });
    report.check(
      'schema.list-tables-labels-type',
      targetTable?.type === expectedTableType,
      { expected: expectedTableType, actual: targetTable?.type },
    );

    const described = await callA('describe_table', {
      connection: connection.name,
      database: connection.database,
      schema: target.schema,
      table: target.table,
    });
    results.schema.describe_table = described.value;
    report.check('schema.describe-table-not-error', !described.isError, described.text);
    const describedColumns = listPayload(described.value, 'columns').items;
    report.check(
      'schema.describe-table-columns-match-direct',
      JSON.stringify(basicColumnShape(describedColumns)) === JSON.stringify(directCatalog),
      {
        mcp: basicColumnShape(describedColumns),
        direct: directCatalog,
      },
    );

    const describedMeta = await callA('describe_table', {
      connection: connection.name,
      database: connection.database,
      schema: target.schema,
      table: target.table,
      include_metadata: true,
    });
    results.schema.describe_table_metadata = {
      columns: listPayload(describedMeta.value, 'columns').items.length,
      indexes: describedMeta.value?.indexes?.length,
      constraints: describedMeta.value?.constraints?.length,
    };
    report.check('schema.describe-table-metadata-not-error', !describedMeta.isError, describedMeta.text);
    const describedMetaColumns = listPayload(describedMeta.value, 'columns').items;
    report.check(
      'schema.describe-table-metadata-columns-match-direct',
      JSON.stringify(basicColumnShape(describedMetaColumns)) === JSON.stringify(directCatalog),
      {
        mcp: basicColumnShape(describedMetaColumns),
        direct: directCatalog,
      },
    );
    report.check(
      'schema.describe-table-metadata-shape',
      Array.isArray(describedMeta.value?.indexes)
        && Array.isArray(describedMeta.value?.constraints)
        && (describedMeta.value?.row_estimate === null || typeof describedMeta.value?.row_estimate === 'number')
        && (describedMeta.value?.comment === null || typeof describedMeta.value?.comment === 'string'),
      results.schema.describe_table_metadata,
    );

    const searchPattern = target.columns[0].name;
    const searched = await callA('search_columns', {
      connection: connection.name,
      database: connection.database,
      schema: target.schema,
      pattern: searchPattern,
    });
    const searchMatches = listPayload(searched.value, 'matches').items;
    results.schema.search_columns = { pattern: searchPattern, count: searched.value?.count };
    report.check('schema.search-columns-not-error', !searched.isError, searched.text);
    report.check(
      'schema.search-columns-finds-target-column',
      searchMatches.some(
        (entry) => entry?.table === target.table && entry?.column === searchPattern,
      ),
      { pattern: searchPattern, sample: searchMatches.slice(0, 3) },
    );
    if (searched.value?.truncated !== true) {
      report.check(
        'schema.search-columns-count-matches',
        searched.value?.count === searchMatches.length,
        { count: searched.value?.count, matches: searchMatches.length },
      );
    }

    const summary = await callA('get_schema_summary', {
      connection: connection.name,
      database: connection.database,
      schema: target.schema,
    });
    const summaryTables = listPayload(summary.value, 'tables').items;
    results.schema.get_schema_summary = {
      total_tables: summary.value?.total_tables,
      returned: summaryTables.length,
      truncated: summary.value?.truncated,
    };
    report.check('schema.get-schema-summary-not-error', !summary.isError, summary.text);
    report.check(
      'schema.get-schema-summary-counts-every-object',
      summary.value?.total_tables === before.objects,
      { mcp: summary.value?.total_tables, direct: before.objects, truncated: summary.value?.truncated },
    );
    if (summary.value?.truncated !== true) {
      const summaryTarget = summaryTables.find((entry) => entry?.name === target.table);
      report.check(
        'schema.get-schema-summary-target-column-count',
        summaryTarget?.column_count === target.columns.length,
        { target: summaryTarget, expected_columns: target.columns.length },
      );
    }

    const erd = await callA('get_erd', {
      connection: connection.name,
      database: connection.database,
      schema: target.schema,
      tables: [target.table],
    });
    const erdTables = listPayload(erd.value, 'tables').items;
    results.schema.get_erd = {
      total_tables: erd.value?.total_tables,
      total_relationships: erd.value?.total_relationships,
      relationships_returned: erd.value?.relationships?.length,
    };
    report.check('schema.get-erd-not-error', !erd.isError, erd.text);
    report.check(
      'schema.get-erd-returns-the-requested-table',
      erdTables.length === 1 && erdTables[0]?.name === target.table,
      { tables: erdTables.map((table) => table?.name) },
    );
    report.check(
      'schema.get-erd-columns-match-describe',
      JSON.stringify(canonicalColumns(erdTables[0]?.columns))
        === JSON.stringify(canonicalColumns(describedColumns)),
      { erd: canonicalColumns(erdTables[0]?.columns), described: canonicalColumns(describedColumns) },
    );
    if (erd.value?.truncated !== true) {
      report.check(
        'schema.get-erd-relationship-total-matches',
        erd.value?.total_relationships === (erd.value?.relationships?.length ?? 0),
        results.schema.get_erd,
      );
    }

    const preview = await callA('open_table', {
      connection: connection.name,
      schema: target.schema,
      table: target.table,
    });
    results.schema.open_table = {
      row_count: preview.value?.preview?.row_count,
      truncated: preview.value?.preview?.truncated,
    };
    report.check('schema.open-table-not-error', !preview.isError, preview.text);
    report.check(
      'schema.open-table-shape',
      preview.value?.opened === true
        && preview.value?.schema === target.schema
        && preview.value?.table === target.table
        && typeof preview.value?.note === 'string'
        && (preview.value?.preview?.rows?.length ?? 0) <= 100,
      {
        opened: preview.value?.opened,
        schema: preview.value?.schema,
        table: preview.value?.table,
        row_count: preview.value?.preview?.row_count,
      },
    );
    report.check(
      'schema.open-table-columns-match-direct',
      JSON.stringify(canonicalColumns(preview.value?.preview?.columns))
        === JSON.stringify(canonicalColumns(before.preview.columns)),
      {
        mcp: canonicalColumns(preview.value?.preview?.columns),
        direct: canonicalColumns(before.preview.columns),
      },
    );
    if (before.preview.rows.length < 100) {
      report.check(
        'schema.open-table-rows-match-direct',
        JSON.stringify(canonicalRows(preview.value?.preview?.rows))
          === JSON.stringify(canonicalRows(before.preview.rows)),
        {
          mcp_rows: preview.value?.preview?.rows?.length,
          direct_rows: before.preview.rows.length,
        },
      );
    } else {
      report.check(
        'schema.open-table-rows-bounded',
        (preview.value?.preview?.rows?.length ?? 0) <= 100,
        {
          mcp_rows: preview.value?.preview?.rows?.length,
          direct_rows: before.preview.rows.length,
          note: 'Both previews are unordered LIMIT 100; exact row-set equality is only asserted below 100 rows.',
        },
      );
    }
    const missing = await callA('open_table', {
      connection: connection.name,
      schema: target.schema,
      table: 'sql_mcp_verify_missing_table',
    });
    report.check('schema.open-table-missing-is-error', missing.isError, missing.text.slice(0, 200));
    const badIdentifier = await callA('open_table', {
      connection: connection.name,
      schema: target.schema,
      table: 'sql_mcp_verify_table"; DROP TABLE sql_mcp_verify_table; --',
    });
    report.check(
      'schema.open-table-unsafe-identifier-is-error',
      badIdentifier.isError,
      badIdentifier.text.slice(0, 200),
    );

    // ---------------------------------------------------------------- local workspace lifecycle
    const folder = await callA('manage_query_folders', {
      connection: connection.name,
      database: connection.database,
      action: 'create',
      name: 'verify-postgres',
    });
    report.check('workspace.folder-create', !folder.isError && typeof folder.value?.folderId === 'string', folder.value);
    const saved = await callA('manage_saved_queries', {
      connection: connection.name,
      database: connection.database,
      action: 'create',
      title: 'verify postgres read',
      content: target.read_sql,
      folderId: folder.value?.folderId,
    });
    report.check('workspace.query-create', !saved.isError && typeof saved.value?.queryId === 'string', saved.value);
    const fetched = await callA('manage_saved_queries', { action: 'get', queryId: saved.value?.queryId });
    report.check('workspace.query-get', fetched.value?.content === target.read_sql, {
      title: fetched.value?.title,
    });
    const listed = await callA('manage_saved_queries', {
      connection: connection.name,
      database: connection.database,
      action: 'list',
    });
    report.check(
      'workspace.query-list',
      listPayload(listed.value, 'queries').items.some((entry) => entry?.id === saved.value?.queryId),
      { count: listed.value?.count },
    );
    const tab = await callA('manage_query_tab', {
      connection: connection.name,
      database: connection.database,
      action: 'create',
      title: 'verify postgres tab',
      sql: target.read_sql,
      execute: true,
    });
    report.check(
      'workspace.tab-create-and-execute',
      !tab.isError && typeof tab.value?.tabId === 'string' && tab.value?.result !== undefined,
      { value: tab.value, text: tab.text.slice(0, 240) },
    );
    const closed = await callA('manage_query_tab', { action: 'close', tabId: tab.value?.tabId });
    report.check('workspace.tab-close', closed.value?.status === 'closed', {
      value: closed.value,
      text: closed.text.slice(0, 240),
    });
    const removedQuery = await callA('manage_saved_queries', {
      action: 'delete',
      queryId: saved.value?.queryId,
    });
    report.check('workspace.query-delete', removedQuery.value?.status === 'deleted', removedQuery.value);
    const removedFolder = await callA('manage_query_folders', {
      action: 'delete',
      folderId: folder.value?.folderId,
    });
    report.check('workspace.folder-delete', removedFolder.value?.status === 'deleted', removedFolder.value);

    // ---------------------------------------------------------------- writes refused
    results.refusals = [];
    for (const probe of postgresWriteProbes(target)) {
      const attempt = await callA('execute_sql', {
        connection: connection.name,
        database: connection.database,
        sql: probe.sql,
      });
      const outcome = attempt.isError ? 'error' : 'accepted';
      results.refusals.push({ id: probe.id, outcome, text: attempt.text.slice(0, 240) });
      report.check(
        `refusal.execute_sql.${probe.id}`,
        attempt.isError && /Read-only connections/.test(attempt.text),
        { sql: probe.sql, text: attempt.text.slice(0, 240) },
      );
    }
    const writeTab = await callA('manage_query_tab', {
      connection: connection.name,
      database: connection.database,
      action: 'create',
      sql: postgresWriteProbes(target).find((probe) => probe.id === 'update').sql,
      execute: true,
    });
    report.check(
      'refusal.query-tab-execute',
      writeTab.isError && /Read-only connections/.test(writeTab.text),
      writeTab.text.slice(0, 240),
    );
    if (!writeTab.isError && writeTab.value?.tabId) {
      await callA('manage_query_tab', { action: 'close', tabId: writeTab.value.tabId });
    }

    // ---------------------------------------------------------------- the state did not move
    const afterA = await withPostgresDirect(async ({ pool }) => ({
      fingerprint: await postgresFingerprint(pool, target),
      objects: await postgresObjectCount(pool, target.schema),
    }));
    results.afterSessionA = afterA;
    report.check(
      'state.fingerprint-unchanged-after-session-A',
      JSON.stringify(afterA.fingerprint) === JSON.stringify(before.fingerprint),
      { before: before.fingerprint, after: afterA.fingerprint },
    );
    report.check(
      'state.object-count-unchanged-after-session-A',
      afterA.objects === before.objects,
      { before: before.objects, after: afterA.objects },
    );

    results.auditSessionA = scopeAudit(runDir, redact, connection, target);
    report.check('scope.sessionA-no-violations', results.auditSessionA.violations.length === 0, {
      violations: results.auditSessionA.violations,
      callsAudited: results.auditSessionA.callsAudited,
    });

    const shutdownA = await sessionA.close();
    results.shutdownA = shutdownA;
    report.check('lifecycle.sessionA-exited-on-stdin-eof', shutdownA.exitAfterStdinEnd === true, shutdownA);

    // ---------------------------------------------------------------- session B (SDK client)
    const sessionB = await sdkSession({ label: 'B-sdk', runDir, redact });
    results.sessionB = { pid: sessionB.pid, serverInfo: sessionB.serverInfo };
    const readB = await sessionB.callTool('execute_sql', {
      connection: connection.name,
      database: connection.database,
      row_limit: POSTGRES_READ_ROW_LIMIT,
      sql: target.read_sql,
    });
    const readBValue = parseToolJson(readB);
    results.readSessionB = readBValue;
    report.check('read.sessionB-not-error', readB?.isError !== true, toolText(readB));
    report.check(
      'read.sessionB-matches-sessionA',
      JSON.stringify(canonicalRows(readBValue?.rows)) === JSON.stringify(canonicalRows(readA.value?.rows))
        && JSON.stringify(canonicalColumns(readBValue?.columns)) === JSON.stringify(canonicalColumns(readA.value?.columns)),
      { sessionA: readA.value?.rows?.length, sessionB: readBValue?.rows?.length },
    );
    const writeB = await sessionB.callTool('execute_sql', {
      connection: connection.name,
      database: connection.database,
      sql: postgresWriteProbes(target).find((probe) => probe.id === 'update').sql,
    });
    report.check(
      'refusal.sessionB-update',
      writeB?.isError === true && /Read-only connections/.test(toolText(writeB) ?? ''),
      toolText(writeB)?.slice(0, 240),
    );
    const closeB = await sessionB.close();
    results.shutdownB = closeB;
    report.check('lifecycle.sessionB-closed', Boolean(closeB.exit), closeB.exit);

    // ---------------------------------------------------------------- final state
    const after = await withPostgresDirect(async ({ pool }) => ({
      fingerprint: await postgresFingerprint(pool, target),
      objects: await postgresObjectCount(pool, target.schema),
    }));
    results.after = after;
    report.check(
      'state.fingerprint-unchanged',
      JSON.stringify(after.fingerprint) === JSON.stringify(before.fingerprint),
      { before: before.fingerprint, after: after.fingerprint },
    );
    report.check(
      'state.object-count-unchanged',
      after.objects === before.objects,
      { before: before.objects, after: after.objects },
    );

    results.audit = scopeAudit(runDir, redact, connection, target);
    report.check('scope.no-violations', results.audit.violations.length === 0, {
      violations: results.audit.violations,
      callsAudited: results.audit.callsAudited,
      sessions: results.audit.sessions,
    });
    report.check(
      'scope.every-tool-called',
      expectedTools.every((name) => results.audit.toolsCalled.includes(name)),
      { toolsCalled: results.audit.toolsCalled },
    );
  } finally {
    for (const session of sessions) {
      if (!session.shutdown) await session.close().catch(() => {});
    }
  }

  const verdict = report.verdict;
  writeJson(runDir, 'postgres-drive.json', JSON.parse(redact(JSON.stringify({
    ...results,
    verdict,
    checks: report.checks,
  }))));
  printChecks(report);
  process.stdout.write(`\nverdict: ${verdict}\nrun: ${runDir}\n`);
  process.exitCode = verdict === 'pass' ? 0 : 1;
}

await main();
