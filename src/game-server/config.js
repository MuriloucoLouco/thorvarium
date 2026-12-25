'use strict';

const { load_storage_config } = require('../shared/storage/config.js');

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

function parse_bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

function parse_csv_list(value, fallback = []) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parts = String(value).split(',');
  const result = [];
  for (const part of parts) {
    const item = part.trim();
    if (item) {
      result.push(item);
    }
  }
  return result;
}

function load_config(env = process.env) {
  const default_proxies = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
  const default_reserved = ['admin', 'moderador', 'moderator', 'sistema', 'system'];
  const port = env.PORT !== undefined
    ? Number.parseInt(String(env.PORT), 10)
    : 9000;
  const accounts_file = env.ACCOUNTS_FILE !== undefined
    ? env.ACCOUNTS_FILE
    : 'data/accounts.json';
  const motd_delay_ms = env.MOTD_DELAY_MS !== undefined
    ? Math.max(0, Number.parseInt(String(env.MOTD_DELAY_MS), 10) || 0)
    : 300;
  const reserved_usernames = env.RESERVED_USERNAMES !== undefined
    ? parse_csv_list(env.RESERVED_USERNAMES, [])
    : default_reserved;

  return Object.freeze({
    host: env.HOST || '0.0.0.0',
    port,
    debug_mode: parse_bool(env.DEBUG_MODE, false),

    // Limites de usuários, conexões e moderação
    max_users: parse_positive_int(env.MAX_USERS, 99999),
    max_connections_per_ip: parse_positive_int(env.MAX_CONNECTIONS_PER_IP, 10),
    trusted_proxy_ips: parse_csv_list(env.TRUSTED_PROXY_IPS, default_proxies),
    trusted_proxy_max_connections: parse_positive_int(env.TRUSTED_PROXY_MAX_CONNECTIONS, 200),
    banned_ips: parse_csv_list(env.BANNED_IPS, []),
    reserved_usernames,

    // Limites de rede / memória por socket
    max_packet_bytes: parse_positive_int(env.MAX_PACKET_BYTES, 64 * 1024),
    max_write_queue_bytes: parse_positive_int(env.MAX_WRITE_QUEUE_BYTES, 256 * 1024),

    // Limites de conteúdo / anti-spam
    max_username_length: parse_positive_int(env.MAX_USERNAME_LENGTH, 32),
    max_chat_length: parse_positive_int(env.MAX_CHAT_LENGTH, 300),
    max_battle_payload_length: parse_positive_int(env.MAX_BATTLE_PAYLOAD_LENGTH, 16 * 1024),
    chat_rate_limit_max: parse_positive_int(env.CHAT_RATE_LIMIT_MAX, 5),
    chat_rate_limit_window_ms: parse_positive_int(env.CHAT_RATE_LIMIT_WINDOW_MS, 4000),
    login_rate_limit_max: parse_positive_int(env.LOGIN_RATE_LIMIT_MAX, 10),
    login_rate_limit_window_ms: parse_positive_int(env.LOGIN_RATE_LIMIT_WINDOW_MS, 10000),
    auth_rate_limit_max: parse_positive_int(env.AUTH_RATE_LIMIT_MAX, 5),
    auth_rate_limit_window_ms: parse_positive_int(env.AUTH_RATE_LIMIT_WINDOW_MS, 60000),
    register_rate_limit_max: parse_positive_int(env.REGISTER_RATE_LIMIT_MAX, 5),
    register_rate_limit_window_ms: parse_positive_int(env.REGISTER_RATE_LIMIT_WINDOW_MS, 3600000),
    register_global_rate_limit_max: parse_positive_int(env.REGISTER_GLOBAL_RATE_LIMIT_MAX, 30),

    // Heartbeat e expiração
    heartbeat_interval_ms: parse_positive_int(env.HEARTBEAT_INTERVAL_MS, 30000),
    heartbeat_timeout_ms: parse_positive_int(env.HEARTBEAT_TIMEOUT_MS, 90000),
    challenge_ttl_ms: parse_positive_int(env.CHALLENGE_TTL_MS, 60000),

    // Log em arquivo, registro de batalhas, contas e MOTD
    log_file: env.LOG_FILE || '',
    log_format: env.LOG_FORMAT || 'text',
    record_battles: parse_bool(env.RECORD_BATTLES, false),
    replays_dir: env.REPLAYS_DIR || 'data/replays',
    accounts_file,
    identify_timeout_ms: parse_positive_int(env.IDENTIFY_TIMEOUT_MS, 30000),
    motd_enabled: parse_bool(env.MOTD_ENABLED, true),
    motd_delay_ms,
    motd_text: env.MOTD_TEXT || '',
    authoritative_battle: parse_bool(env.AUTHORITATIVE_BATTLE, true),
    authoritative_mode: (() => {
      const m = String(env.AUTHORITATIVE_MODE || 'balanced').trim().toLowerCase();
      if (m === 'strict' || m === 'audit' || m === 'balanced') return m;
      return 'balanced';
    })(),
    storage_config: load_storage_config(env),
  });
}

module.exports = { load_config };
