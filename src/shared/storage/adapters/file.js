'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { strip_ansi } = require('../../logger.js');

function get_daily_date_str(date = new Date()) {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function normalize_stats(st) {
  const src = st && typeof st === 'object' ? st : {};
  return {
    wins: Number(src.wins) || 0,
    losses: Number(src.losses) || 0,
    draws: Number(src.draws) || 0,
    streak: Number(src.streak) || 0,
    best_streak: Number(src.best_streak) || 0,
  };
}

function create_file_adapter(config = {}, { logger = null } = {}) {
  const accounts_file = config.accounts_file !== undefined
    ? config.accounts_file
    : 'data/accounts.json';
  const resolved_accounts_file = accounts_file ? path.resolve(accounts_file) : '';
  const resolved_chat_dir = path.resolve(config.chat_history_dir || 'data/chat');
  const resolved_replays_dir = path.resolve(config.replays_dir || 'data/replays');
  const resolved_logs_dir = path.resolve(config.logs_dir || 'data/logs');
  const explicit_log_file = config.log_file ? path.resolve(config.log_file) : '';
  const use_json_logs = String(config.log_format || 'text').toLowerCase() === 'json';

  // Cache local das contas para gravar atomicamente o arquivo JSON completo
  const accounts_cache = new Map();
  // Stream por caminho de arquivo de log
  const log_streams = new Map();

  function load_accounts_sync() {
    accounts_cache.clear();
    if (!resolved_accounts_file || !fs.existsSync(resolved_accounts_file)) {
      return accounts_cache;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(resolved_accounts_file, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [key, val] of Object.entries(raw)) {
          const valid_entry = val
            && typeof val.username === 'string'
            && typeof val.salt === 'string'
            && typeof val.hash === 'string';
          if (!valid_entry) {
            continue;
          }
          accounts_cache.set(key.toLowerCase(), {
            username: val.username,
            salt: val.salt,
            hash: val.hash,
            created_at: val.created_at || new Date().toISOString(),
            stats: normalize_stats(val.stats),
          });
        }
      }
      if (logger) {
        logger.info(`Contas carregadas de "${resolved_accounts_file}": ${accounts_cache.size}`);
      }
    } catch (err) {
      if (logger) {
        logger.warn(`Falha ao carregar contas de "${resolved_accounts_file}": ${err.message}`);
      }
    }
    return accounts_cache;
  }

  function persist_accounts_sync() {
    if (!resolved_accounts_file) {
      return;
    }
    // Grava em arquivo temporário e renomeia para evitar corrupção em crash.
    const tmp_file = `${resolved_accounts_file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(resolved_accounts_file), { recursive: true });
      const obj = Object.create(null);
      for (const [k, v] of accounts_cache.entries()) {
        obj[k] = v;
      }
      fs.writeFileSync(tmp_file, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp_file, resolved_accounts_file);
    } catch (err) {
      try {
        if (fs.existsSync(tmp_file)) {
          fs.unlinkSync(tmp_file);
        }
      } catch (_) {}
      if (logger) {
        logger.warn(`Falha ao salvar contas em "${resolved_accounts_file}": ${err.message}`);
      }
    }
  }

  function append_daily_jsonl(dir, prefix, record, warn_label) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const date_obj = record && record.ts ? new Date(record.ts) : new Date();
      const target_file = path.join(dir, `${prefix}-${get_daily_date_str(date_obj)}.jsonl`);
      fs.appendFileSync(target_file, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (err) {
      process.stderr.write(`[storage:file] Falha ao gravar ${warn_label}: ${err.message}\n`);
    }
  }

  function get_log_stream(service_name) {
    const safe_service = String(service_name || 'server').replace(/[^a-zA-Z0-9_-]/g, '_');
    const target = explicit_log_file || path.join(resolved_logs_dir, `${safe_service}.log`);
    if (log_streams.has(target)) {
      return log_streams.get(target);
    }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const stream = fs.createWriteStream(target, { flags: 'a', encoding: 'utf8' });
      stream.on('error', () => {
        log_streams.delete(target);
      });
      log_streams.set(target, stream);
      return stream;
    } catch (err) {
      process.stderr.write(`[storage:file] Falha ao abrir arquivo de log "${target}": ${err.message}\n`);
      return null;
    }
  }

  return {
    name: 'file',
    async init() {},
    accounts: {
      load_all_sync() {
        return new Map(load_accounts_sync());
      },
      async load_all() {
        return new Map(load_accounts_sync());
      },
      save(key, account) {
        accounts_cache.set(String(key).toLowerCase(), account);
        persist_accounts_sync();
      },
      async flush() {},
    },
    chat: {
      append(entry) {
        append_daily_jsonl(resolved_chat_dir, 'chat', entry, 'histórico de chat');
      },
      async flush() {},
    },
    replays: {
      save(record) {
        const ts_date = record && record.ended_at ? new Date(record.ended_at) : new Date();
        try {
          fs.mkdirSync(resolved_replays_dir, { recursive: true });
          const target_file = path.join(resolved_replays_dir, `battles-${get_daily_date_str(ts_date)}.jsonl`);
          fs.appendFileSync(target_file, `${JSON.stringify(record)}\n`, 'utf8');
        } catch (err) {
          process.stderr.write(`[storage:file] Falha ao gravar replay: ${err.message}\n`);
        }
      },
      async get_last_battle_id() {
        if (!fs.existsSync(resolved_replays_dir)) {
          return 0;
        }
        let max_id = 0;
        try {
          const files = fs.readdirSync(resolved_replays_dir)
            .filter((f) => f.startsWith('battles-') && f.endsWith('.jsonl'));
          for (const file of files) {
            const content = fs.readFileSync(path.join(resolved_replays_dir, file), 'utf8');
            for (const line of content.split('\n')) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed);
                const bid = Number(parsed && parsed.battle_id);
                if (Number.isFinite(bid) && bid > max_id) {
                  max_id = bid;
                }
              } catch (_) {}
            }
          }
        } catch (err) {
          process.stderr.write(`[storage:file] Falha ao ler último battle_id: ${err.message}\n`);
        }
        return max_id;
      },
      async flush() {},
    },
    logs: {
      write(record) {
        const stream = get_log_stream(record.service);
        if (!stream || !stream.writable) {
          return;
        }
        const clean_msg = strip_ansi(record.msg);
        if (use_json_logs) {
          const out = { ts: record.ts, level: record.level };
          if (record.service) {
            out.service = record.service;
          }
          out.msg = clean_msg;
          if (record.extra !== undefined) {
            out.extra = record.extra;
          }
          stream.write(`${JSON.stringify(out)}\n`);
          return;
        }

        const svc = record.service ? ` [${record.service}]` : '';
        let extra_str = '';
        if (record.extra !== undefined) {
          const raw_extra = typeof record.extra === 'string'
            ? strip_ansi(record.extra)
            : JSON.stringify(record.extra);
          extra_str = ` ${raw_extra}`;
        }
        stream.write(`${record.ts} [${record.level}]${svc} ${clean_msg}${extra_str}\n`);
      },
      async flush() {},
    },
    async flush() {},
    async close() {
      const pending = [];
      for (const stream of log_streams.values()) {
        pending.push(new Promise((resolve) => stream.end(resolve)));
      }
      log_streams.clear();
      await Promise.all(pending);
    },
  };
}

module.exports = { create_adapter: create_file_adapter };
