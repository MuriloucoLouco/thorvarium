'use strict';

const VALID_BACKENDS = new Set(['file', 'sqlite', 'postgres', 'mongodb', 'none']);

function parse_positive_int(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return fallback;
}

function normalize_backend(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (VALID_BACKENDS.has(normalized)) {
    return normalized;
  }
  const valid_list = [...VALID_BACKENDS].join(', ');
  throw new Error(`Backend de armazenamento inválido: "${value}". Valores aceitos: ${valid_list}.`);
}

function first_defined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      return v;
    }
  }
  return undefined;
}

function load_storage_config(env = process.env) {
  const default_backend = normalize_backend(env.STORAGE_BACKEND, 'file');
  const log_file = env.LOG_FILE || '';

  // Todos os tipos (contas, chat, replays e logs) fazem fallback para STORAGE_BACKEND
  // quando não especificados ou comentados no .env. Use STORAGE_*=none para desativar.
  // Se LOG_FILE for informado (legado), logs usam file por padrão.
  const logs_fallback = log_file ? 'file' : default_backend;

  const accounts_raw = first_defined(env.STORAGE_ACCOUNTS, env.ACCOUNTS_STORAGE);
  const chat_raw = first_defined(env.STORAGE_CHAT, env.CHAT_HISTORY_STORAGE);
  const replays_raw = first_defined(env.STORAGE_REPLAYS, env.REPLAYS_STORAGE);
  const logs_raw = first_defined(env.STORAGE_LOGS, env.LOGS_STORAGE);

  const accounts_file = env.ACCOUNTS_FILE !== undefined
    ? env.ACCOUNTS_FILE
    : 'data/accounts.json';

  return Object.freeze({
    backend: default_backend,
    accounts_storage: normalize_backend(accounts_raw, default_backend),
    chat_history_storage: normalize_backend(chat_raw, default_backend),
    replays_storage: normalize_backend(replays_raw, default_backend),
    logs_storage: normalize_backend(logs_raw, logs_fallback),

    // Caminhos locais (file / sqlite)
    accounts_file,
    chat_history_dir: first_defined(env.CHAT_DIR, env.CHAT_HISTORY_DIR) || 'data/chat',
    replays_dir: env.REPLAYS_DIR || 'data/replays',
    logs_dir: env.LOGS_DIR || 'data/logs',
    log_file,
    log_format: env.LOG_FORMAT || 'text',
    sqlite_file: env.SQLITE_FILE || 'data/thorvarium.sqlite',

    // Bancos externos (POSTGRES_URL ou alias DATABASE_URL usado por hospedagens)
    database_url: first_defined(env.POSTGRES_URL, env.DATABASE_URL) || '',
    mongodb_uri: env.MONGODB_URI || '',
    mongodb_db: env.MONGODB_DB || 'thorvarium',

    // Intervalo de flush em lote para chat/replays/logs em bancos externos
    flush_interval_ms: parse_positive_int(env.STORAGE_FLUSH_INTERVAL_MS, 2000),
  });
}

module.exports = { load_storage_config, VALID_BACKENDS };
