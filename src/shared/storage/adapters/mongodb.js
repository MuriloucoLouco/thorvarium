'use strict';

const { require_optional } = require('../loader.js');

function create_mongodb_adapter(config = {}, { mongo_client = null } = {}) {
  const flush_interval_ms = config.flush_interval_ms || 2000;
  const db_name = config.mongodb_db || 'thorvarium';

  let client = mongo_client || null;
  let db = null;
  let initialized = false;
  let init_promise = null;
  let flush_timer = null;
  let in_flight_flush = null;

  const account_queues = new Map();
  const account_writes = new Set();
  const chat_buffer = [];
  const replay_buffer = [];
  const log_buffer = [];

  async function init() {
    if (initialized) {
      return;
    }
    if (init_promise) {
      return init_promise;
    }
    init_promise = (async () => {
      if (!client) {
        if (!config.mongodb_uri) {
          throw new Error('Backend "mongodb" selecionado, mas MONGODB_URI não foi definida.');
        }
        const { MongoClient } = require_optional('mongodb', 'mongodb');
        client = new MongoClient(config.mongodb_uri);
        await client.connect();
      }
      db = client.db(db_name);
      initialized = true;

      flush_timer = setInterval(() => {
        flush_buffers().catch(() => {});
      }, flush_interval_ms);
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

  async function flush_collection(buffer, collection_name, label) {
    if (buffer.length === 0 || !db) {
      return;
    }
    const batch = buffer.splice(0, buffer.length);
    try {
      await db.collection(collection_name).insertMany(batch);
    } catch (err) {
      process.stderr.write(`[storage:mongodb] Falha ao gravar ${label}: ${err.message}\n`);
    }
  }

  async function flush_accounts() {
    while (account_writes.size > 0) {
      await Promise.allSettled([...account_writes]);
    }
  }

  async function flush_buffers() {
    if (in_flight_flush) {
      await in_flight_flush;
    }
    if (!db || (chat_buffer.length === 0 && replay_buffer.length === 0 && log_buffer.length === 0)) {
      return;
    }
    const run = (async () => {
      while (db && (chat_buffer.length > 0 || replay_buffer.length > 0 || log_buffer.length > 0)) {
        await Promise.all([
          flush_collection(chat_buffer, 'chat_messages', 'chat'),
          flush_collection(replay_buffer, 'battle_replays', 'replay'),
          flush_collection(log_buffer, 'server_logs', 'log'),
        ]);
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
    name: 'mongodb',
    init,
    accounts: {
      async load_all() {
        await init();
        const docs = await db.collection('accounts').find({}).toArray();
        const map = new Map();
        for (const doc of docs) {
          if (!doc || typeof doc.key !== 'string') {
            continue;
          }
          const st = doc.stats && typeof doc.stats === 'object' ? doc.stats : {};
          map.set(doc.key.toLowerCase(), {
            username: doc.username,
            salt: doc.salt,
            hash: doc.hash,
            created_at: doc.created_at || new Date().toISOString(),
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
        if (!db) {
          return;
        }
        const normalized_key = String(key).toLowerCase();
        const snapshot = {
          key: normalized_key,
          username: account.username,
          salt: account.salt,
          hash: account.hash,
          created_at: account.created_at,
          stats: account.stats ? { ...account.stats } : {},
        };
        const prev = account_queues.get(normalized_key) || Promise.resolve();
        const task = prev
          .catch(() => {})
          .then(() => db.collection('accounts').updateOne(
            { key: normalized_key },
            { $set: snapshot },
            { upsert: true }
          ))
          .catch((err) => {
            process.stderr.write(`[storage:mongodb] Falha ao salvar conta "${normalized_key}": ${err.message}\n`);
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
        chat_buffer.push({ ...entry });
      },
      flush: flush_buffers,
    },
    replays: {
      save(record) {
        replay_buffer.push({ ...record });
      },
      async get_last_battle_id() {
        await init();
        const cursor = db.collection('battle_replays').find({}, { projection: { battle_id: 1 } });
        const docs = typeof cursor.sort === 'function'
          ? await cursor.sort({ battle_id: -1 }).limit(1).toArray()
          : await cursor.toArray();
        let max_id = 0;
        for (const doc of docs) {
          const bid = Number(doc && doc.battle_id);
          if (Number.isFinite(bid) && bid > max_id) {
            max_id = bid;
          }
        }
        return max_id;
      },
      flush: flush_buffers,
    },
    logs: {
      write(record) {
        log_buffer.push({ ...record });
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
      if (client && typeof client.close === 'function') {
        await client.close();
      }
      client = null;
      db = null;
      initialized = false;
      init_promise = null;
    },
  };
}

module.exports = { create_adapter: create_mongodb_adapter };
