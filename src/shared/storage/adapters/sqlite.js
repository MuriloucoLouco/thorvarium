'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { require_optional } = require('../loader.js');

function open_sqlite_driver(sqlite_file, injected_db = null) {
  if (injected_db) return injected_db;

  const resolved = path.resolve(sqlite_file);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  // Tenta node:sqlite nativo (Node 22.5+); se não houver, usa better-sqlite3 sob demanda
  try {
    const node_sqlite = require('node:sqlite');
    if (node_sqlite && typeof node_sqlite.DatabaseSync === 'function') {
      return new node_sqlite.DatabaseSync(resolved);
    }
  } catch (_) {}

  const Database = require_optional('better-sqlite3', 'sqlite');
  return new Database(resolved);
}

function create_sqlite_adapter(config = {}, { sqlite_db = null } = {}) {
  const sqlite_file = config.sqlite_file || 'data/thorvarium.sqlite';
  let db = null;
  let stmts = null;

  function ensure_init() {
    if (db) return;
    db = open_sqlite_driver(sqlite_file, sqlite_db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        key TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        salt TEXT NOT NULL,
        hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        stats TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        room_id TEXT,
        kind TEXT NOT NULL,
        sender TEXT NOT NULL,
        target TEXT,
        text TEXT NOT NULL,
        extra TEXT
      );
      CREATE TABLE IF NOT EXISTS battle_replays (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        battle_id INTEGER,
        room_id TEXT,
        started_at TEXT,
        ended_at TEXT,
        duration_ms INTEGER,
        winner TEXT,
        reason TEXT,
        rounds INTEGER,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_battle_replays_battle_id ON battle_replays (battle_id);
      CREATE TABLE IF NOT EXISTS server_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        service TEXT,
        msg TEXT NOT NULL,
        extra TEXT
      );
    `);

    stmts = {
      load_accounts: db.prepare('SELECT key, username, salt, hash, created_at, stats FROM accounts'),
      upsert_account: db.prepare(`
        INSERT INTO accounts (key, username, salt, hash, created_at, stats)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          username = excluded.username,
          salt = excluded.salt,
          hash = excluded.hash,
          created_at = excluded.created_at,
          stats = excluded.stats
      `),
      insert_chat: db.prepare(`
        INSERT INTO chat_messages (ts, room_id, kind, sender, target, text, extra)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      insert_replay: db.prepare(`
        INSERT INTO battle_replays (battle_id, room_id, started_at, ended_at, duration_ms, winner, reason, rounds, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      max_battle_id: db.prepare('SELECT COALESCE(MAX(battle_id), 0) AS max_id FROM battle_replays'),
      insert_log: db.prepare(`
        INSERT INTO server_logs (ts, level, service, msg, extra)
        VALUES (?, ?, ?, ?, ?)
      `),
    };
  }

  function safe_exec(label, fn) {
    try {
      ensure_init();
      fn();
    } catch (err) {
      process.stderr.write(`[storage:sqlite] Falha em ${label}: ${err.message}\n`);
    }
  }

  return {
    name: 'sqlite',
    async init() {
      ensure_init();
    },
    accounts: {
      async load_all() {
        ensure_init();
        const map = new Map();
        const rows = stmts.load_accounts.all();
        for (const row of rows) {
          let stats = {};
          try { stats = JSON.parse(row.stats); } catch (_) {}
          map.set(String(row.key).toLowerCase(), {
            username: row.username,
            salt: row.salt,
            hash: row.hash,
            created_at: row.created_at,
            stats: {
              wins: Number(stats.wins) || 0,
              losses: Number(stats.losses) || 0,
              draws: Number(stats.draws) || 0,
              streak: Number(stats.streak) || 0,
              best_streak: Number(stats.best_streak) || 0,
            },
          });
        }
        return map;
      },
      save(key, account) {
        safe_exec('accounts.save', () => {
          stmts.upsert_account.run(
            String(key).toLowerCase(),
            account.username,
            account.salt,
            account.hash,
            account.created_at,
            JSON.stringify(account.stats)
          );
        });
      },
      async flush() {},
    },
    chat: {
      append(entry) {
        safe_exec('chat.append', () => {
          stmts.insert_chat.run(
            entry.ts || new Date().toISOString(),
            entry.room_id || null,
            entry.kind || 'chat',
            entry.sender || '',
            entry.target || null,
            entry.text || '',
            entry.extra !== undefined ? JSON.stringify(entry.extra) : null
          );
        });
      },
      async flush() {},
    },
    replays: {
      save(record) {
        safe_exec('replays.save', () => {
          const result = record && record.result ? record.result : {};
          stmts.insert_replay.run(
            record.battle_id ?? null,
            record.room_id || null,
            record.started_at || null,
            record.ended_at || null,
            record.duration_ms ?? null,
            result.winner || null,
            result.reason || null,
            result.rounds ?? null,
            JSON.stringify(record)
          );
        });
      },
      async get_last_battle_id() {
        ensure_init();
        try {
          const row = typeof stmts.max_battle_id.get === 'function'
            ? stmts.max_battle_id.get()
            : (typeof stmts.max_battle_id.all === 'function' ? stmts.max_battle_id.all()[0] : null);
          const max_id = Number(row && row.max_id);
          return Number.isFinite(max_id) && max_id > 0 ? max_id : 0;
        } catch (err) {
          process.stderr.write(`[storage:sqlite] Falha em replays.get_last_battle_id: ${err.message}\n`);
          return 0;
        }
      },
      async flush() {},
    },
    logs: {
      write(record) {
        safe_exec('logs.write', () => {
          stmts.insert_log.run(
            record.ts || new Date().toISOString(),
            record.level || 'INFO',
            record.service || null,
            record.msg || '',
            record.extra !== undefined ? JSON.stringify(record.extra) : null
          );
        });
      },
      async flush() {},
    },
    async flush() {},
    async close() {
      if (db && typeof db.close === 'function') {
        db.close();
      }
      db = null;
      stmts = null;
    },
  };
}

module.exports = { create_adapter: create_sqlite_adapter };
