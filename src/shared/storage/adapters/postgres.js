'use strict';

const { require_optional } = require('../loader.js');

function safe_json(value) {
  if (value === undefined) {
    return null;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? null : serialized;
  } catch (_) {
    return null;
  }
}

function create_postgres_adapter(config = {}, { pg_pool = null } = {}) {
  const flush_interval_ms = config.flush_interval_ms || 2000;
  let pool = pg_pool || null;
  let pool_error_bound = false;
  let initialized = false;
  let init_promise = null;
  let flush_timer = null;
  let in_flight_flush = null;

  const account_queues = new Map();
  const account_writes = new Set();
  const chat_buffer = [];
  const replay_buffer = [];
  const log_buffer = [];

  function bind_pool_error_handler(p) {
    if (pool_error_bound || !p || typeof p.on !== 'function') {
      return;
    }
    pool_error_bound = true;
    p.on('error', (err) => {
      process.stderr.write(`[storage:postgres] Erro em conexão ociosa do pool: ${err.message}\n`);
    });
  }

  function ensure_pool() {
    if (pool) {
      bind_pool_error_handler(pool);
      return pool;
    }
    if (!config.database_url) {
      throw new Error('Backend "postgres" selecionado, mas DATABASE_URL não foi definida.');
    }
    const { Pool } = require_optional('pg', 'postgres');
    pool = new Pool({ connectionString: config.database_url });
    bind_pool_error_handler(pool);
    return pool;
  }

  async function init() {
    if (initialized) {
      return;
    }
    if (init_promise) {
      return init_promise;
    }
    init_promise = (async () => {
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
        CREATE INDEX IF NOT EXISTS idx_battle_replays_battle_id ON battle_replays (battle_id);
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
    })();

    try {
      await init_promise;
    } finally {
      init_promise = null;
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
            safe_json(entry.extra),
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
            safe_json(record) || '{}',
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
            safe_json(record.extra),
          ]
        );
      } catch (err) {
        process.stderr.write(`[storage:postgres] Falha ao gravar log: ${err.message}\n`);
      }
    }
  }

  async function flush_accounts() {
    while (account_writes.size > 0) {
      await Promise.allSettled([...account_writes]);
    }
  }

  async function flush_buffers() {
    // Aguarda qualquer flush em andamento para evitar fechar o pool com queries em voo.
    if (in_flight_flush) {
      await in_flight_flush;
    }
    if (chat_buffer.length === 0 && replay_buffer.length === 0 && log_buffer.length === 0) {
      return;
    }
    const run = (async () => {
      while (chat_buffer.length > 0 || replay_buffer.length > 0 || log_buffer.length > 0) {
        await Promise.all([flush_chat(), flush_replays(), flush_logs()]);
      }
    })();
    in_flight_flush = run;
    try {
      await run;
    } finally {
      if (in_flight_flush === run) {
        in_flight_flush = null;
      }
    }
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
        // Captura snapshot síncrono dos dados antes de enfileirar para evitar mutações concorrentes.
        const params = [
          normalized_key,
          account.username,
          account.salt,
          account.hash,
          account.created_at,
          safe_json(account.stats) || '{}',
        ];
        const prev = account_queues.get(normalized_key) || Promise.resolve();
        const task = prev
          .catch(() => {})
          .then(() => p.query(
            `INSERT INTO accounts (key, username, salt, hash, created_at, stats)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (key) DO UPDATE SET
               username = EXCLUDED.username,
               salt = EXCLUDED.salt,
               hash = EXCLUDED.hash,
               created_at = EXCLUDED.created_at,
               stats = EXCLUDED.stats`,
            params
          ))
          .catch((err) => {
            process.stderr.write(`[storage:postgres] Falha ao salvar conta "${normalized_key}": ${err.message}\n`);
          })
          .finally(() => {
            account_writes.delete(task);
            if (account_queues.get(normalized_key) === task) {
              account_queues.delete(normalized_key);
            }
          });
        account_queues.set(normalized_key, task);
        account_writes.add(task);
      },
      flush: flush_accounts,
    },
    chat: {
      append(entry) {
        chat_buffer.push(entry);
      },
      flush: flush_buffers,
    },
    replays: {
      save(record) {
        replay_buffer.push(record);
      },
      async get_last_battle_id() {
        await init();
        const { rows } = await ensure_pool().query(
          'SELECT COALESCE(MAX(battle_id), 0) AS max_id FROM battle_replays'
        );
        const max_id = Number(rows && rows[0] && rows[0].max_id);
        return Number.isFinite(max_id) && max_id > 0 ? max_id : 0;
      },
      flush: flush_buffers,
    },
    logs: {
      write(record) {
        log_buffer.push(record);
      },
      flush: flush_buffers,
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
      pool_error_bound = false;
      initialized = false;
      init_promise = null;
    },
  };
}

module.exports = { create_adapter: create_postgres_adapter };
