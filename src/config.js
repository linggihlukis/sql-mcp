import fs from 'node:fs';
import path from 'node:path';
import { AppError } from './errors.js';
import { DIALECTS } from './dialects/index.js';

const DEFAULT_CONFIG_PATH = path.resolve(process.cwd(), 'config.json');
const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data');
const DEFAULT_MAX_ROW_LIMIT = 500;
const DEFAULT_MAX_RESULT_BYTES = 262_144;
const DEFAULT_DOTENV_FILE = '.env';
const DEFAULT_QUERY_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const TOOL_PROFILES = Object.freeze(['full', 'core']);
const DEFAULT_TOOL_PROFILE = 'full';

function readToolProfile(env) {
  const raw = env.SQL_MCP_TOOL_PROFILE;
  if (raw === undefined || raw === '') return DEFAULT_TOOL_PROFILE;
  const value = String(raw).trim();
  if (!TOOL_PROFILES.includes(value)) {
    throw new AppError(
      `SQL_MCP_TOOL_PROFILE has unsupported value "${value}"; use ${TOOL_PROFILES.join(' or ')}.`,
      { code: 'CONFIG_INVALID' },
    );
  }
  return value;
}

function parseDotEnv(content) {
  const values = {};
  for (const rawLine of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const assignment = line.startsWith('export ') ? line.slice(7).trim() : line;
    const separator = assignment.indexOf('=');
    if (separator <= 0) continue;
    const key = assignment.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = assignment.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    values[key] = value;
  }
  return values;
}

function readDotEnvFile(filePath) {
  try {
    return parseDotEnv(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new AppError(`Could not read dotenv file "${filePath}".`, {
      code: 'DOTENV_READ_FAILED',
      cause: error,
    });
  }
}

function readJsonFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new AppError(`Could not read configuration file "${filePath}".`, {
      code: 'CONFIG_READ_FAILED',
      cause: error,
    });
  }

  try {
    return JSON.parse(content);
  } catch (error) {
    throw new AppError(`Configuration file "${filePath}" is not valid JSON.`, {
      code: 'CONFIG_PARSE_FAILED',
      cause: error,
    });
  }
}

function requiredString(value, field, connectionName) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AppError(`Connection "${connectionName}" requires a non-empty ${field}.`, {
      code: 'CONFIG_INVALID',
    });
  }
  return value.trim();
}

function positiveInteger(value, fallback, field, connectionName) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result <= 0) {
    throw new AppError(`Connection "${connectionName}" has an invalid ${field}.`, {
      code: 'CONFIG_INVALID',
    });
  }
  return result;
}

// A missing key means read-only. Any other value must be a real boolean, because Boolean() turns
// "" and 0 into false (write-enabled) and "false" into true (read-only), and a config typo must not
// silently choose which of those you get.
function readOnlyFlag(value, connectionName) {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') {
    throw new AppError(
      `Connection "${connectionName}" has an invalid read_only; use true or false.`,
      { code: 'CONFIG_INVALID' },
    );
  }
  return value;
}

function normalizeConnection(rawConnection, index, env) {
  if (!rawConnection || typeof rawConnection !== 'object') {
    throw new AppError(`Connection at index ${index} must be an object.`, {
      code: 'CONFIG_INVALID',
    });
  }

  const name = requiredString(rawConnection.name, 'name', `index ${index}`);
  const dbType = String(rawConnection.db_type ?? 'mssql').toLowerCase();
  const dialect = DIALECTS[dbType];
  if (!dialect) {
    throw new AppError(
      `Connection "${name}" has unsupported db_type "${dbType}"; use ${Object.keys(DIALECTS).join(' or ')}.`,
      { code: 'CONFIG_INVALID' },
    );
  }

  const username = rawConnection.username_env
    ? env[requiredString(rawConnection.username_env, 'username_env', name)]
    : rawConnection.username;
  const password = rawConnection.password_env
    ? env[requiredString(rawConnection.password_env, 'password_env', name)]
    : rawConnection.password;

  if (typeof username !== 'string' || username.trim() === '') {
    throw new AppError(
      `Connection "${name}" needs a username through username_env or a non-empty username value.`,
      { code: 'CONFIG_SECRET_MISSING' },
    );
  }
  // An empty password is a real configuration for MySQL (Laragon ships accounts with none). A
  // password that is not there at all is still a missing secret.
  const passwordAllowed = typeof password === 'string'
    && (password.length > 0 || dialect.config.allowEmptyPassword);
  if (!passwordAllowed) {
    throw new AppError(
      `Connection "${name}" needs a password through password_env or a non-empty password value.`,
      { code: 'CONFIG_SECRET_MISSING' },
    );
  }

  const host = requiredString(rawConnection.host, 'host', name);
  const port = positiveInteger(rawConnection.port, dialect.config.defaultPort, 'port', name);
  const database = requiredString(rawConnection.database, 'database', name);
  const normalizedUsername = requiredString(username, 'username', name);
  const maxRowLimit = positiveInteger(
    rawConnection.max_row_limit,
    DEFAULT_MAX_ROW_LIMIT,
    'max_row_limit',
    name,
  );
  const queryTimeoutMs = positiveInteger(
    rawConnection.query_timeout_ms,
    DEFAULT_QUERY_TIMEOUT_MS,
    'query_timeout_ms',
    name,
  );
  const maxResultBytes = positiveInteger(
    rawConnection.max_result_bytes,
    DEFAULT_MAX_RESULT_BYTES,
    'max_result_bytes',
    name,
  );
  const connectionTimeoutMs = positiveInteger(
    rawConnection.connection_timeout_ms,
    DEFAULT_CONNECTION_TIMEOUT_MS,
    'connection_timeout_ms',
    name,
  );
  const readOnly = readOnlyFlag(rawConnection.read_only, name);
  if (dialect.config.readOnlyOnly && !readOnly) {
    throw new AppError(
      `Connection "${name}" uses db_type "${dbType}", which is read-only in this release; set read_only true.`,
      { code: 'CONFIG_INVALID' },
    );
  }

  return {
    name,
    db_type: dbType,
    host,
    port,
    database,
    username: normalizedUsername,
    password,
    read_only: readOnly,
    max_row_limit: maxRowLimit,
    max_result_bytes: maxResultBytes,
    query_timeout_ms: queryTimeoutMs,
    connection_timeout_ms: connectionTimeoutMs,
    options: dialectOptions(rawConnection.options, dialect, name),
  };
}

/**
 * Options for one connection, restricted to the keys its dialect reads.
 *
 * A key another dialect owns is rejected rather than dropped, because `encrypt: true` on a MySQL
 * entry states TLS intent that mysql2 would silently ignore. A key no dialect owns is kept, which
 * is how this has always behaved.
 */
function dialectOptions(rawOptions, dialect, connectionName) {
  if (rawOptions === undefined) return { ...dialect.config.optionDefaults };
  if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    throw new AppError(`Connection "${connectionName}" has invalid options.`, {
      code: 'CONFIG_INVALID',
    });
  }
  const own = dialect.config.optionKeys;
  for (const key of Object.keys(rawOptions)) {
    if (own.includes(key)) continue;
    const owner = Object.values(DIALECTS).find((other) => other.config.optionKeys.includes(key));
    if (owner) {
      throw new AppError(
        `Connection "${connectionName}" has option "${key}", which belongs to db_type "${owner.name}", not "${dialect.name}".`,
        { code: 'CONFIG_INVALID' },
      );
    }
  }
  return { ...dialect.config.optionDefaults, ...rawOptions };
}

export function loadConfig({ env = process.env } = {}) {
  const configPath = path.resolve(env.SQL_MCP_CONFIG || DEFAULT_CONFIG_PATH);
  const dotenvPath = path.resolve(
    env.SQL_MCP_DOTENV || path.join(path.dirname(configPath), DEFAULT_DOTENV_FILE),
  );
  const mergedEnv = { ...readDotEnvFile(dotenvPath), ...env };
  const toolProfile = readToolProfile(mergedEnv);
  const rawConfig = readJsonFile(configPath);
  if (!Array.isArray(rawConfig.connections) || rawConfig.connections.length === 0) {
    throw new AppError('Configuration must contain a non-empty connections array.', {
      code: 'CONFIG_INVALID',
    });
  }

  const connections = rawConfig.connections.map((connection, index) =>
    normalizeConnection(connection, index, mergedEnv),
  );
  const names = new Set();
  for (const connection of connections) {
    if (names.has(connection.name)) {
      throw new AppError(`Duplicate connection name "${connection.name}".`, {
        code: 'CONFIG_INVALID',
      });
    }
    names.add(connection.name);
  }

  return {
    configPath,
    dotenvPath,
    dataDir: path.resolve(mergedEnv.SQL_MCP_DATA_DIR || DEFAULT_DATA_DIR),
    toolProfile,
    connections,
  };
}

export const configDefaults = Object.freeze({
  maxRowLimit: DEFAULT_MAX_ROW_LIMIT,
  maxResultBytes: DEFAULT_MAX_RESULT_BYTES,
  queryTimeoutMs: DEFAULT_QUERY_TIMEOUT_MS,
  connectionTimeoutMs: DEFAULT_CONNECTION_TIMEOUT_MS,
});
