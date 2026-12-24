'use strict';

const { require_optional } = require('../loader.js');

function create_postgres_adapter(config = {}, { pg_pool = null } = {}) {
  const flush_interval_ms = config.flush_interval_ms || 2000;
  let pool = pg_pool || null;
  let initialized = false;
  let flush_timer = null;

  const account_writes = new Set();
  const chat_buffer = [];
  const replay_buffer = [];
  const log_buffer = [];

  function ensure_pool() {
    if (pool) {
      return pool;
    }
    if (!config.database_url) {
      throw new Error('Backend "postgres" selecionado, mas DATABASE_URL não foi definida.');
    }
    const { Pool } = require_optional('pg', 'postgres');
    pool = new Pool({ connectionString: config.database_url });
    return pool;
  }

  async function init() {
    if (initialized) {
      return;
    }
    const p = ensure_pool();
    await p.query(`
      CREATE TABLE IF NOT EXISTS accounts (
        key TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        salt TEXT NOT NULL,
        hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        stats JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_messages (
        id BIGSERIAL PRIMARY KEY,
        ts TIMESTAMPTZ NOT NULL,
        room_id TEXT,
        kind TEXT NOT NULL,
        sender TEXT NOT NULL,
        target TEXT,
        text TEXT NOT NULL,
        extra JSONB
      );
      CREATE TABLE IF NOT EXISTS battle_replays (
        id BIGSERIAL PRIMARY KEY,
        battle_id INTEGER,
        room_id TEXT,
        started_at TIMESTAMPTZ,
        ended_at TIMESTAMPTZ,
        duration_ms INTEGER,
        winner TEXT,
        reason TEXT,
        rounds INTEGER,
        payload JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS server_logs (
        id BIGSERIAL PRIMARY KEY,
        ts TIMESTAMPTZ NOT NULL,
        level TEXT NOT NULL,
        service TEXT,
        msg TEXT NOT NULL,
        extra JSONB
      );
    `);
    initialized = true;

    flush_timer = setInterval(() => {
      flush_buffers().catch(() => {});
    }, flush_interval_ms);
    // Não impede o encerramento do processo se ainda houver timer ativo.
    if (flush_timer.unref) {
      flush_timer.unref();
    }
  }

  async function flush_chat() {
    if (chat_buffer.length === 0) {
      return;
    }
    const batch = chat_buffer.splice(0, chat_buffer.length);
    const p = ensure_pool();
    for (const entry of batch) {
      try {
        await p.query(
          `INSERT INTO chat_messages (ts, room_id, kind, sender, target, text, extra)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            entry.ts || new Date().toISOString(),
            entry.room_id || null,
            entry.kind || 'chat',
            entry.sender || '',
            entry.target || null,
            entry.text || '',
            entry.extra !== undefined ? JSON.stringify(entry.extra) : null,
          ]
        );
      } catch (err) {
        process.stderr.write(`[storage:postgres] Falha ao gravar chat: ${err.message}\n`);
      }
    }
  }

  async function flush_replays() {
    if (replay_buffer.length === 0) {
      return;
    }
    const batch = replay_buffer.splice(0, replay_buffer.length);
    const p = ensure_pool();
    for (const record of batch) {
      const result = record && record.result ? record.result : {};
      try {
        await p.query(
          `INSERT INTO battle_replays (battle_id, room_id, started_at, ended_at, duration_ms, winner, reason, rounds, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            record.battle_id ?? null,
            record.room_id || null,
            record.started_at || null,
            record.ended_at || null,
            record.duration_ms ?? null,
            result.winner || null,
            result.reason || null,
            result.rounds ?? null,
            JSON.stringify(record),
          ]
        );
      } catch (err) {
        process.stderr.write(`[storage:postgres] Falha ao gravar replay: ${err.message}\n`);
      }
    }
  }

  async function flush_logs() {
    if (log_buffer.length === 0) {
      return;
    }
    const batch = log_buffer.splice(0, log_buffer.length);
    const p = ensure_pool();
    for (const record of batch) {
      try {
        await p.query(
          `INSERT INTO server_logs (ts, level, service, msg, extra)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            record.ts || new Date().toISOString(),
            record.level || 'INFO',
            record.service || null,
            record.msg || '',
            record.extra !== undefined ? JSON.stringify(record.extra) : null,
          ]
        );
      } catch (err) {
        process.stderr.write(`[storage:postgres] Falha ao gravar log: ${err.message}\n`);
      }
    }
  }

  async function flush_accounts() {
    if (account_writes.size === 0) {
      return;
    }
    await Promise.allSettled([...account_writes]);
  }

  async function flush_buffers() {
    await Promise.all([flush_chat(), flush_replays(), flush_logs()]);
  }

  return {
    name: 'postgres',
    init,
    accounts: {
      async load_all() {
        await init();
        const { rows } = await ensure_pool().query(
          'SELECT key, username, salt, hash, created_at, stats FROM accounts'
        );
        const map = new Map();
        for (const row of rows) {
          const st = row.stats && typeof row.stats === 'object' ? row.stats : {};
          map.set(String(row.key).toLowerCase(), {
            username: row.username,
            salt: row.salt,
            hash: row.hash,
            created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
            stats: {
              wins: Number(st.wins) || 0,
              losses: Number(st.losses) || 0,
              draws: Number(st.draws) || 0,
              streak: Number(st.streak) || 0,
              best_streak: Number(st.best_streak) || 0,
            },
          });
        }
        return map;
      },
      save(key, account) {
        const p = ensure_pool();
        const normalized_key = String(key).toLowerCase();
        const task = p.query(
          `INSERT INTO accounts (key, username, salt, hash, created_at, stats)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (key) DO UPDATE SET
             username = EXCLUDED.username,
             salt = EXCLUDED.salt,
             hash = EXCLUDED.hash,
             created_at = EXCLUDED.created_at,
             stats = EXCLUDED.stats`,
          [
            normalized_key,
            account.username,
            account.salt,
            account.hash,
            account.created_at,
            JSON.stringify(account.stats),
          ]
        ).catch((err) => {
          process.stderr.write(`[storage:postgres] Falha ao salvar conta "${normalized_key}": ${err.message}\n`);
        }).finally(() => {
          account_writes.delete(task);
        });
        account_writes.add(task);
      },
      flush: flush_accounts,
    },
    chat: {
      append(entry) {
        chat_buffer.push(entry);
      },
      flush: flush_chat,
    },
    replays: {
      save(record) {
        replay_buffer.push(record);
      },
      flush: flush_replays,
    },
    logs: {
      write(record) {
        log_buffer.push(record);
      },
      flush: flush_logs,
    },
    async flush() {
      await Promise.all([flush_accounts(), flush_buffers()]);
    },
    async close() {
      if (flush_timer) {
        clearInterval(flush_timer);
        flush_timer = null;
      }
      await Promise.all([flush_accounts(), flush_buffers()]);
      if (pool && typeof pool.end === 'function') {
        await pool.end();
      }
      pool = null;
      initialized = false;
    },
  };
}

module.exports = { create_adapter: create_postgres_adapter };
