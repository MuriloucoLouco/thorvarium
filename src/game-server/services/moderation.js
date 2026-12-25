'use strict';

function check_rate_limit(buckets, key, max_events, window_ms, now = Date.now()) {
  if (buckets.size > 2000 && !buckets.has(key)) {
    const prune_cutoff = now - window_ms;
    for (const [k, ts_list] of buckets.entries()) {
      if (ts_list.length === 0 || ts_list[ts_list.length - 1] <= prune_cutoff) {
        buckets.delete(k);
      }
    }
  }

  let timestamps = buckets.get(key);
  if (!timestamps) {
    timestamps = [];
    buckets.set(key, timestamps);
  }

  const cutoff = now - window_ms;
  while (timestamps.length > 0 && timestamps[0] <= cutoff) {
    timestamps.shift();
  }

  if (timestamps.length >= max_events) {
    return false;
  }

  timestamps.push(now);
  return true;
}

function normalize_ip(ip) {
  if (!ip) return 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function register_connection(state, ip) {
  const key = normalize_ip(ip);
  if (state.banned_ips.has(key)) {
    return false;
  }
  const limit = state.trusted_proxy_ips.has(key) || state.trusted_proxy_ips.has(ip)
    ? state.trusted_proxy_max_connections
    : state.max_connections_per_ip;
  const current = state.connections_by_ip.get(key) || 0;
  if (current >= limit) {
    return false;
  }
  state.connections_by_ip.set(key, current + 1);
  return true;
}

function release_connection(state, ip, socket) {
  const key = normalize_ip(ip);
  const current = state.connections_by_ip.get(key) || 0;
  if (current <= 1) {
    state.connections_by_ip.delete(key);
  } else {
    state.connections_by_ip.set(key, current - 1);
  }
  if (socket) {
    state.chat_buckets.delete(socket);
    state.login_buckets.delete(socket);
    state.auth_buckets.delete(socket);
    state.register_buckets.delete(socket);
  }
}

function create_moderation({
  max_connections_per_ip = 10,
  trusted_proxy_ips = [],
  trusted_proxy_max_connections = 200,
  banned_ips = [],
  reserved_usernames = [],
  chat_rate_limit_max = 5,
  chat_rate_limit_window_ms = 4000,
  login_rate_limit_max = 10,
  login_rate_limit_window_ms = 10000,
  auth_rate_limit_max = 5,
  auth_rate_limit_window_ms = 60000,
  register_rate_limit_max = 5,
  register_rate_limit_window_ms = 3600000,
  register_global_rate_limit_max = 30,
} = {}) {
  const state = {
    max_connections_per_ip,
    trusted_proxy_ips: new Set(trusted_proxy_ips.map(normalize_ip)),
    trusted_proxy_max_connections,
    banned_ips: new Set(banned_ips.map(normalize_ip)),
    reserved_usernames: new Set(reserved_usernames.map((n) => String(n).toLowerCase())),
    connections_by_ip: new Map(),
    chat_buckets: new Map(),
    login_buckets: new Map(),
    auth_buckets: new Map(),
    register_buckets: new Map(),
  };

  return {
    is_banned: (ip) => state.banned_ips.has(normalize_ip(ip)),
    is_trusted_proxy: (ip) => state.trusted_proxy_ips.has(normalize_ip(ip)) || state.trusted_proxy_ips.has(ip),
    is_reserved_username: (username) =>
      typeof username === 'string' && state.reserved_usernames.has(username.toLowerCase()),
    register_connection: (ip) => register_connection(state, ip),
    release_connection: (ip, socket) => release_connection(state, ip, socket),
    allow_chat: (socket, now) => check_rate_limit(state.chat_buckets, socket, chat_rate_limit_max, chat_rate_limit_window_ms, now),
    allow_login: (socket, now) => check_rate_limit(state.login_buckets, socket, login_rate_limit_max, login_rate_limit_window_ms, now),
    allow_auth: (key, now) => check_rate_limit(state.auth_buckets, key, auth_rate_limit_max, auth_rate_limit_window_ms, now),
    allow_register: (key, now) => check_rate_limit(state.register_buckets, key, register_rate_limit_max, register_rate_limit_window_ms, now),
    allow_global_register: (now) => check_rate_limit(state.register_buckets, '__global__', register_global_rate_limit_max, register_rate_limit_window_ms, now),
  };
}

module.exports = { create_moderation, check_rate_limit };
