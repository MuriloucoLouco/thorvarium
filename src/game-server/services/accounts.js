'use strict';

const crypto = require('node:crypto');
const { create_adapter: create_file_adapter } = require('../../shared/storage/adapters/file.js');

const MIN_PASSWORD_LENGTH = 4;
const MAX_PASSWORD_LENGTH = 64;

function hash_password(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function default_stats() {
  return { wins: 0, losses: 0, draws: 0, streak: 0, best_streak: 0 };
}

function create_accounts_service({ accounts_file = '', storage = null, logger = null } = {}) {
  // lower_username -> { username, salt, hash, created_at, stats }
  let accounts = new Map();

  // Quando nenhum storage externo é injetado, mantém fallback direto em arquivo JSON
  // (retrocompatibilidade com testes unitários antigos que passam só accounts_file).
  const adapter = storage || create_file_adapter({ accounts_file }, { logger }).accounts;

  if (typeof adapter.load_all_sync === 'function') {
    accounts = adapter.load_all_sync();
  }

  async function init() {
    if (typeof adapter.load_all === 'function') {
      const loaded = await adapter.load_all();
      if (loaded instanceof Map) {
        accounts = loaded;
      }
    }
  }

  async function flush() {
    if (typeof adapter.flush === 'function') {
      await adapter.flush();
    }
  }

  function is_registered(username) {
    if (typeof username !== 'string' || !username) {
      return false;
    }
    return accounts.has(username.toLowerCase());
  }

  function register(username, password, initial_stats = null) {
    if (typeof username !== 'string' || !username) {
      return { ok: false, error: 'invalid_username' };
    }
    const key = username.toLowerCase();
    if (accounts.has(key)) {
      return { ok: false, error: 'already_registered' };
    }
    const invalid_pass = typeof password !== 'string'
      || password.length < MIN_PASSWORD_LENGTH
      || password.length > MAX_PASSWORD_LENGTH;
    if (invalid_pass) {
      return { ok: false, error: 'invalid_password' };
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hash_password(password, salt);
    const base = initial_stats || default_stats();

    const account = {
      username,
      salt,
      hash,
      created_at: new Date().toISOString(),
      stats: {
        wins: Number(base.wins) || 0,
        losses: Number(base.losses) || 0,
        draws: Number(base.draws) || 0,
        streak: Number(base.streak) || 0,
        best_streak: Number(base.best_streak) || 0,
      },
    };
    accounts.set(key, account);
    adapter.save(key, account);
    return { ok: true, account };
  }

  function verify(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') {
      return false;
    }
    const acc = accounts.get(username.toLowerCase());
    if (!acc) {
      return false;
    }
    const derived = Buffer.from(hash_password(password, acc.salt), 'hex');
    const expected = Buffer.from(acc.hash, 'hex');
    if (derived.length !== expected.length) {
      return false;
    }
    // Comparação em tempo constante evita vazamento de timing da senha.
    return crypto.timingSafeEqual(derived, expected);
  }

  function get_stats(username) {
    if (typeof username !== 'string') {
      return null;
    }
    const acc = accounts.get(username.toLowerCase());
    if (!acc) {
      return null;
    }
    return { username: acc.username, ...acc.stats };
  }

  function update_stats(username, updater) {
    if (typeof username !== 'string') {
      return null;
    }
    const key = username.toLowerCase();
    const acc = accounts.get(key);
    if (!acc) {
      return null;
    }
    updater(acc.stats);
    adapter.save(key, acc);
    return { username: acc.username, ...acc.stats };
  }

  function list_stats() {
    const out = [];
    for (const acc of accounts.values()) {
      out.push({ username: acc.username, ...acc.stats });
    }
    return out;
  }

  return {
    init,
    flush,
    is_registered,
    register,
    verify,
    get_stats,
    update_stats,
    list_stats,
  };
}

module.exports = { create_accounts_service, MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH };
