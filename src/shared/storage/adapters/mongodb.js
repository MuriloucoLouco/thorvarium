'use strict';

const { require_optional } = require('../loader.js');

function create_mongodb_adapter(config = {}, { mongo_client = null } = {}) {
  const flush_interval_ms = config.flush_interval_ms || 2000;
  const db_name = config.mongodb_db || 'thorvarium';

  let client = mongo_client || null;
  let db = null;
  let initialized = false;
  let flush_timer = null;

  const account_writes = new Set();
  const chat_buffer = [];
  const replay_buffer = [];
  const log_buffer = [];

  async function init() {
    if (initialized) {
      return;
    }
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
    if (account_writes.size === 0) {
      return;
    }
    await Promise.allSettled([...account_writes]);
  }

  async function flush_buffers() {
    await Promise.all([
      flush_collection(chat_buffer, 'chat_messages', 'chat'),
      flush_collection(replay_buffer, 'battle_replays', 'replay'),
      flush_collection(log_buffer, 'server_logs', 'log'),
    ]);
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
        const task = db.collection('accounts').updateOne(
          { key: normalized_key },
          { $set: { key: normalized_key, ...account } },
          { upsert: true }
        ).catch((err) => {
          process.stderr.write(`[storage:mongodb] Falha ao salvar conta "${normalized_key}": ${err.message}\n`);
        }).finally(() => {
          account_writes.delete(task);
        });
        account_writes.add(task);
      },
      flush: flush_accounts,
    },
    chat: {
      append(entry) {
        chat_buffer.push({ ...entry });
      },
      flush: () => flush_collection(chat_buffer, 'chat_messages', 'chat'),
    },
    replays: {
      save(record) {
        replay_buffer.push({ ...record });
      },
      flush: () => flush_collection(replay_buffer, 'battle_replays', 'replay'),
    },
    logs: {
      write(record) {
        log_buffer.push({ ...record });
      },
      flush: () => flush_collection(log_buffer, 'server_logs', 'log'),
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
    },
  };
}

module.exports = { create_adapter: create_mongodb_adapter };
