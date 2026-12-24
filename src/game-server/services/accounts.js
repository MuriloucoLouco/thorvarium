'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MIN_PASSWORD_LENGTH = 4;
const MAX_PASSWORD_LENGTH = 64;

function hash_password(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function default_stats() {
  return { wins: 0, losses: 0, draws: 0, streak: 0, best_streak: 0 };
}

function create_accounts_service({ accounts_file = '', logger = null } = {}) {
  // lower_username -> { username, salt, hash, created_at, stats }
  const accounts = new Map();
  const resolved_file = accounts_file ? path.resolve(accounts_file) : '';

  if (resolved_file && fs.existsSync(resolved_file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(resolved_file, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [key, val] of Object.entries(raw)) {
          if (val && typeof val.username === 'string' && typeof val.salt === 'string' && typeof val.hash === 'string') {
            const st = val.stats && typeof val.stats === 'object' ? val.stats : {};
            accounts.set(key.toLowerCase(), {
              username: val.username,
              salt: val.salt,
              hash: val.hash,
              created_at: val.created_at || new Date().toISOString(),
              stats: {
                wins: Number(st.wins) || 0,
                losses: Number(st.losses) || 0,
                draws: Number(st.draws) || 0,
                streak: Number(st.streak) || 0,
                best_streak: Number(st.best_streak) || 0,
              },
            });
          }
        }
      }
      if (logger) logger.info(`Contas carregadas de "${resolved_file}": ${accounts.size}`);
    } catch (err) {
      if (logger) logger.warn(`Falha ao carregar contas de "${resolved_file}": ${err.message}`);
    }
  }

  function persist() {
    if (!resolved_file) return;
    const tmp_file = `${resolved_file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(resolved_file), { recursive: true });
      const obj = Object.create(null);
      for (const [k, v] of accounts.entries()) {
        obj[k] = v;
      }
      fs.writeFileSync(tmp_file, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp_file, resolved_file);
    } catch (err) {
      try {
        if (fs.existsSync(tmp_file)) fs.unlinkSync(tmp_file);
      } catch (_) {}
      if (logger) logger.warn(`Falha ao salvar contas em "${resolved_file}": ${err.message}`);
    }
  }

  function is_registered(username) {
    if (typeof username !== 'string' || !username) return false;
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
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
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
    persist();
    return { ok: true, account };
  }

  function verify(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') return false;
    const acc = accounts.get(username.toLowerCase());
    if (!acc) return false;
    const derived = Buffer.from(hash_password(password, acc.salt), 'hex');
    const expected = Buffer.from(acc.hash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }

  function get_stats(username) {
    if (typeof username !== 'string') return null;
    const acc = accounts.get(username.toLowerCase());
    if (!acc) return null;
    return { username: acc.username, ...acc.stats };
  }

  function update_stats(username, updater) {
    if (typeof username !== 'string') return null;
    const acc = accounts.get(username.toLowerCase());
    if (!acc) return null;
    updater(acc.stats);
    persist();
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
    is_registered,
    register,
    verify,
    get_stats,
    update_stats,
    list_stats,
  };
}

module.exports = { create_accounts_service, MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH };
