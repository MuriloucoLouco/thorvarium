'use strict';

function parse_positive_int(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parse_bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function load_web_config(env = process.env) {
  return Object.freeze({
    host: env.WEB_HOST || '0.0.0.0',
    port: env.WEB_PORT !== undefined ? Number.parseInt(String(env.WEB_PORT), 10) : 8080,
    game_host: env.GAME_HOST || '127.0.0.1',
    game_port: env.GAME_PORT !== undefined ? Number.parseInt(String(env.GAME_PORT), 10) : 9000,
    ws_max_connections_per_ip: parse_positive_int(env.WS_MAX_CONNECTIONS_PER_IP, 10),
    ws_max_frame_bytes: parse_positive_int(env.WS_MAX_FRAME_BYTES, 128 * 1024),
    trust_proxy: parse_bool(env.TRUST_PROXY, false),
    allowed_origins: env.ALLOWED_ORIGINS
      ? String(env.ALLOWED_ORIGINS).split(',').map((s) => s.trim()).filter(Boolean)
      : null,
    banned_ips: env.BANNED_IPS
      ? String(env.BANNED_IPS).split(',').map((s) => s.trim()).filter(Boolean)
      : [],
    log_file: env.LOG_FILE || '',
    log_format: env.LOG_FORMAT || 'text',
    debug_mode: parse_bool(env.DEBUG_MODE, false),
  });
}

module.exports = { load_web_config };
