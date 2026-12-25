'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const { load_storage_config } = require('../../src/shared/storage/config.js');
const { require_optional } = require('../../src/shared/storage/loader.js');
const { create_storage } = require('../../src/shared/storage/index.js');
const { create_adapter: create_sqlite_adapter } = require('../../src/shared/storage/adapters/sqlite.js');
const { create_adapter: create_postgres_adapter } = require('../../src/shared/storage/adapters/postgres.js');
const { create_adapter: create_mongodb_adapter } = require('../../src/shared/storage/adapters/mongodb.js');
const { create_server } = require('../../src/game-server/server.js');
const { encode_text } = require('../../src/shared/tools.js');

function create_client(port) {
  let socket;
  let buffer = Buffer.alloc(0);
  const queue = [];
  const waiters = [];

  function connect() {
    return new Promise((resolve, reject) => {
      socket = net.createConnection({ host: '127.0.0.1', port }, resolve);
      socket.once('error', reject);
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        let idx = buffer.indexOf(0);
        while (idx !== -1) {
          const msg = buffer.subarray(0, idx).toString('latin1');
          buffer = buffer.subarray(idx + 1);
          if (waiters.length > 0) waiters.shift()(msg);
          else queue.push(msg);
          idx = buffer.indexOf(0);
        }
      });
    });
  }

  function send(xml) {
    socket.write(xml + '\0', 'latin1');
  }

  function next_message() {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timeout aguardando mensagem')), 2000);
      waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  }

  return { connect, send, next_message, close: () => socket && socket.destroy() };
}

function extract_ticket(xml) {
  return xml.match(/<Ticket>(\d+)<\/Ticket>/)[1];
}

describe('storage: configuração, carregamento sob demanda e adapters', () => {
  it('faz fallback para STORAGE_BACKEND quando STORAGE_* não é definido e desativa com =none', () => {
    const cfg = load_storage_config({});
    assert.equal(cfg.backend, 'file');
    assert.equal(cfg.accounts_storage, 'file');
    assert.equal(cfg.chat_history_storage, 'file');
    assert.equal(cfg.replays_storage, 'file');
    assert.equal(cfg.logs_storage, 'file');

    const cfg_file_none = load_storage_config({
      STORAGE_BACKEND: 'file',
      STORAGE_CHAT: 'none',
      STORAGE_REPLAYS: 'none',
      STORAGE_LOGS: 'none',
    });
    assert.equal(cfg_file_none.accounts_storage, 'file');
    assert.equal(cfg_file_none.chat_history_storage, 'none');
    assert.equal(cfg_file_none.replays_storage, 'none');
    assert.equal(cfg_file_none.logs_storage, 'none');

    const cfg_legacy = load_storage_config({ RECORD_BATTLES: '1', LOG_FILE: 'data/out.log' });
    assert.equal(cfg_legacy.replays_storage, 'file');
    assert.equal(cfg_legacy.logs_storage, 'file');

    const cfg_pg = load_storage_config({ STORAGE_BACKEND: 'postgres' });
    assert.equal(cfg_pg.accounts_storage, 'postgres');
    assert.equal(cfg_pg.chat_history_storage, 'postgres');
    assert.equal(cfg_pg.replays_storage, 'postgres');
    assert.equal(cfg_pg.logs_storage, 'postgres');

    const cfg_pg_none = load_storage_config({
      STORAGE_BACKEND: 'postgres',
      STORAGE_CHAT: 'none',
      STORAGE_REPLAYS: 'none',
      STORAGE_LOGS: 'none',
    });
    assert.equal(cfg_pg_none.accounts_storage, 'postgres');
    assert.equal(cfg_pg_none.chat_history_storage, 'none');
    assert.equal(cfg_pg_none.replays_storage, 'none');
    assert.equal(cfg_pg_none.logs_storage, 'none');
  });

  it('não carrega drivers opcionais no modo padrão e exibe erro amigável se ausente', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-st-lazy-'));
    try {
      const st = create_storage({
        accounts_file: path.join(tmp, 'accounts.json'),
        chat_history_dir: path.join(tmp, 'chat'),
        replays_dir: path.join(tmp, 'replays'),
        logs_storage: 'none',
      });
      assert.equal(st.config.backend, 'file');

      const loaded = Object.keys(require.cache);
      assert.equal(loaded.some((k) => k.includes('node_modules/pg/')), false);
      assert.equal(loaded.some((k) => k.includes('node_modules/mongodb/')), false);
      assert.equal(loaded.some((k) => k.includes('node_modules/better-sqlite3/')), false);

      assert.throws(
        () => require_optional('__pacote_inexistente_thorvarium__', 'teste'),
        /npm install __pacote_inexistente_thorvarium__/
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adapter file persiste contas, chat, replays e logs (sem ANSI)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-st-file-'));
    const st = create_storage({
      backend: 'file',
      accounts_storage: 'file',
      chat_history_storage: 'file',
      replays_storage: 'file',
      logs_storage: 'file',
      accounts_file: path.join(tmp, 'accounts.json'),
      chat_history_dir: path.join(tmp, 'chat'),
      replays_dir: path.join(tmp, 'replays'),
      logs_dir: path.join(tmp, 'logs'),
      log_file: '',
    });

    try {
      await st.init();
      st.accounts.save('Alice', {
        username: 'Alice',
        salt: 'abc',
        hash: 'def',
        created_at: '2026-12-23T00:00:00.000Z',
        stats: { wins: 2, losses: 1, draws: 0, streak: 1, best_streak: 2 },
      });
      st.chat.append({ ts: '2026-12-23T12:00:00.000Z', room_id: 'Thorvarium2', kind: 'chat', sender: 'Alice', target: null, text: 'oi' });
      st.replays.save({ battle_id: 1, room_id: 'Thorvarium2', ended_at: '2026-12-23T12:01:00.000Z', result: { reason: 'battle_won', winner: 'Alice', rounds: 4 } });
      st.logs.write({ ts: '2026-12-23T12:02:00.000Z', level: 'INFO', service: 'game-server', msg: '\x1b[32mServidor ok\x1b[0m' });

      await st.close();

      const reloaded = await st.accounts.load_all();
      assert.equal(reloaded.get('alice').username, 'Alice');
      assert.equal(reloaded.get('alice').stats.wins, 2);

      const chat_line = JSON.parse(fs.readFileSync(path.join(tmp, 'chat', 'chat-2026-12-23.jsonl'), 'utf8').trim());
      assert.equal(chat_line.sender, 'Alice');
      assert.equal(chat_line.text, 'oi');

      const replay_line = JSON.parse(fs.readFileSync(path.join(tmp, 'replays', 'battles-2026-12-23.jsonl'), 'utf8').trim());
      assert.equal(replay_line.result.winner, 'Alice');

      const log_text = fs.readFileSync(path.join(tmp, 'logs', 'game-server.log'), 'utf8');
      assert.match(log_text, /\[INFO\] \[game-server\] Servidor ok/);
      assert.equal(log_text.includes('\x1b['), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adapter sqlite cria tabelas e executa upsert/insert com driver injetado', async () => {
    const exec_calls = [];
    const run_calls = [];
    const mock_db = {
      exec(sql) { exec_calls.push(sql); },
      prepare(sql) {
        return {
          all() {
            return [{
              key: 'bob',
              username: 'Bob',
              salt: 's',
              hash: 'h',
              created_at: '2026-12-23T00:00:00.000Z',
              stats: JSON.stringify({ wins: 3, losses: 0, draws: 0, streak: 3, best_streak: 3 }),
            }];
          },
          run(...args) {
            run_calls.push({ sql, args });
          },
        };
      },
      close() {},
    };

    const ad = create_sqlite_adapter({ sqlite_file: ':memory:' }, { sqlite_db: mock_db });
    await ad.init();
    const accs = await ad.accounts.load_all();
    assert.equal(accs.get('bob').stats.wins, 3);

    ad.accounts.save('Bob', { username: 'Bob', salt: 's', hash: 'h', created_at: '2026-12-23T00:00:00.000Z', stats: { wins: 4, losses: 0, draws: 0, streak: 4, best_streak: 4 } });
    ad.chat.append({ ts: '2026-12-23T00:00:00.000Z', room_id: 'Thorvarium2', kind: 'chat', sender: 'Bob', text: 'ola' });
    ad.replays.save({ battle_id: 9, room_id: 'Thorvarium2', result: { winner: 'Bob', reason: 'battle_won', rounds: 6 } });
    ad.logs.write({ ts: '2026-12-23T00:00:00.000Z', level: 'INFO', service: 'game-server', msg: 'ok' });
    await ad.close();

    assert.equal(exec_calls.length, 1);
    assert.equal(run_calls.length, 4);
  });

  it('adapter postgres executa DDL, upsert e batch flush com pool mockado', async () => {
    const queries = [];
    let ended = false;
    const mock_pool = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.startsWith('SELECT key')) {
          return {
            rows: [{
              key: 'carol',
              username: 'Carol',
              salt: 's',
              hash: 'h',
              created_at: new Date('2026-12-23T00:00:00.000Z'),
              stats: { wins: 1, losses: 0, draws: 0, streak: 1, best_streak: 1 },
            }],
          };
        }
        return { rows: [] };
      },
      async end() {
        ended = true;
      },
    };

    const ad = create_postgres_adapter({ flush_interval_ms: 60000 }, { pg_pool: mock_pool });
    await ad.init();
    const accs = await ad.accounts.load_all();
    assert.equal(accs.get('carol').username, 'Carol');

    ad.accounts.save('Carol', { username: 'Carol', salt: 's', hash: 'h', created_at: '2026-12-23T00:00:00.000Z', stats: { wins: 2, losses: 0, draws: 0, streak: 2, best_streak: 2 } });
    ad.chat.append({ room_id: 'Thorvarium2', kind: 'chat', sender: 'Carol', text: 'gg' });
    ad.replays.save({ battle_id: 2, room_id: 'Thorvarium2', result: { winner: 'Carol', reason: 'battle_won', rounds: 3 } });
    ad.logs.write({ level: 'WARN', service: 'web', msg: 'teste' });

    await ad.close();
    assert.equal(ended, true);
    assert.ok(queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS battle_replays')));
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO accounts')));
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO chat_messages')));
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO battle_replays')));
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO server_logs')));
  });

  it('adapter mongodb executa upsert e insertMany com cliente mockado', async () => {
    const ops = [];
    let closed = false;
    const mock_client = {
      db(name) {
        assert.equal(name, 'thorvarium_test');
        return {
          collection(col) {
            return {
              find() {
                return {
                  async toArray() {
                    return [{
                      key: 'dave',
                      username: 'Dave',
                      salt: 's',
                      hash: 'h',
                      created_at: '2026-12-23T00:00:00.000Z',
                      stats: { wins: 5, losses: 2, draws: 1, streak: 2, best_streak: 4 },
                    }];
                  },
                };
              },
              async updateOne(filter, update, opts) {
                ops.push({ type: 'updateOne', col, filter, update, opts });
              },
              async insertMany(docs) {
                ops.push({ type: 'insertMany', col, count: docs.length });
              },
            };
          },
        };
      },
      async close() {
        closed = true;
      },
    };

    const ad = create_mongodb_adapter(
      { mongodb_db: 'thorvarium_test', flush_interval_ms: 60000 },
      { mongo_client: mock_client }
    );
    await ad.init();
    const accs = await ad.accounts.load_all();
    assert.equal(accs.get('dave').stats.wins, 5);

    ad.accounts.save('Dave', { username: 'Dave', salt: 's', hash: 'h', created_at: '2026-12-23T00:00:00.000Z', stats: { wins: 6, losses: 2, draws: 1, streak: 3, best_streak: 4 } });
    ad.chat.append({ room_id: 'Thorvarium2', kind: 'chat', sender: 'Dave', text: 'oi' });
    ad.replays.save({ battle_id: 7, room_id: 'Thorvarium2', result: { winner: 'Dave' } });
    ad.logs.write({ level: 'INFO', service: 'bots', msg: 'ready' });
    await ad.close();

    assert.equal(closed, true);
    assert.ok(ops.some((o) => o.type === 'updateOne' && o.col === 'accounts'));
    assert.ok(ops.some((o) => o.type === 'insertMany' && o.col === 'chat_messages' && o.count === 1));
    assert.ok(ops.some((o) => o.type === 'insertMany' && o.col === 'battle_replays' && o.count === 1));
    assert.ok(ops.some((o) => o.type === 'insertMany' && o.col === 'server_logs' && o.count === 1));
  });

  it('game-server grava mensagens de chat no histórico via storage', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-st-chat-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      storage_config: {
        backend: 'file',
        chat_history_storage: 'file',
        accounts_file: path.join(tmp, 'accounts.json'),
        chat_history_dir: path.join(tmp, 'chat'),
        logs_storage: 'none',
      },
    });
    const addr = await srv.start();
    const a = create_client(addr.port);

    try {
      await a.connect();
      a.send(`<System.Login msgID="1"><Username>${encode_text('Piloto')}</Username></System.Login>`);
      const id_a = extract_ticket(await a.next_message());
      a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
      await a.next_message();

      const msg = '<font size="12" color="#ffffff">[Piloto]</font><font color="#cccccc"> teste historico</font>\n';
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(msg)}</Chat></Room.Action>`);
      await a.next_message();

      await srv.stop();

      const files = fs.readdirSync(path.join(tmp, 'chat')).filter((f) => f.endsWith('.jsonl'));
      assert.equal(files.length, 1);
      const line = JSON.parse(fs.readFileSync(path.join(tmp, 'chat', files[0]), 'utf8').trim());
      assert.equal(line.kind, 'chat');
      assert.equal(line.sender, 'Piloto');
      assert.equal(line.text, 'teste historico');
    } finally {
      a.close();
      await srv.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('postgres: persiste battle_id sequencial entre reinícios, grava winner/rounds não nulos e protege flush/close/concorrência', async () => {
    // Pool Postgres stateful em memória que simula comportamento real (tabelas, MAX(battle_id), erro pós-end, latência).
    function create_stateful_pg_pool({ query_delay_ms = 0, account_delay_fn = null } = {}) {
      const ee = new EventEmitter();
      const tables = {
        accounts: new Map(),
        chat_messages: [],
        battle_replays: [],
        server_logs: [],
      };
      let ended = false;
      let next_replay_pk = 1;

      ee.tables = tables;
      ee.is_ended = () => ended;
      ee.reset_connection = () => { ended = false; };
      ee.query = async (sql, params = []) => {
        if (ended) {
          throw new Error('Cannot use a pool after calling end on the pool');
        }
        const trimmed = sql.trim();
        let delay = query_delay_ms;
        if (account_delay_fn && trimmed.startsWith('INSERT INTO accounts')) {
          delay = account_delay_fn(params);
        }
        if (delay > 0) {
          await new Promise((r) => setTimeout(r, delay));
          if (ended) {
            throw new Error('Pool closed while query was in flight');
          }
        }

        if (trimmed.startsWith('CREATE TABLE')) {
          return { rows: [] };
        }
        if (trimmed.includes('MAX(battle_id)')) {
          let max_id = 0;
          for (const row of tables.battle_replays) {
            if (typeof row.battle_id === 'number' && row.battle_id > max_id) {
              max_id = row.battle_id;
            }
          }
          return { rows: [{ max_id }] };
        }
        if (trimmed.startsWith('SELECT key, username')) {
          return { rows: [...tables.accounts.values()] };
        }
        if (trimmed.startsWith('INSERT INTO accounts')) {
          const [key, username, salt, hash, created_at, stats_json] = params;
          tables.accounts.set(key, {
            key,
            username,
            salt,
            hash,
            created_at: new Date(created_at),
            stats: JSON.parse(stats_json),
          });
          return { rows: [] };
        }
        if (trimmed.startsWith('INSERT INTO battle_replays')) {
          const [battle_id, room_id, started_at, ended_at, duration_ms, winner, reason, rounds, payload] = params;
          tables.battle_replays.push({
            id: next_replay_pk++,
            battle_id,
            room_id,
            started_at,
            ended_at,
            duration_ms,
            winner,
            reason,
            rounds,
            payload: JSON.parse(payload),
          });
          return { rows: [] };
        }
        if (trimmed.startsWith('INSERT INTO chat_messages')) {
          tables.chat_messages.push({ params });
          return { rows: [] };
        }
        if (trimmed.startsWith('INSERT INTO server_logs')) {
          tables.server_logs.push({ params });
          return { rows: [] };
        }
        return { rows: [] };
      };
      ee.end = async () => {
        ended = true;
      };
      return ee;
    }

    // 1) Reinício do servidor mantendo o mesmo banco Postgres -> battle_id NÃO repete!
    const pg_pool = create_stateful_pg_pool();

    async function run_battle_on_server(mode) {
      pg_pool.reset_connection();
      const storage = create_storage(
        {
          backend: 'postgres',
          accounts_storage: 'postgres',
          chat_history_storage: 'postgres',
          replays_storage: 'postgres',
          logs_storage: 'none',
          flush_interval_ms: 60000,
        },
        { pg_pool }
      );
      const srv = create_server({
        host: '127.0.0.1',
        port: 0,
        silent: true,
        motd_enabled: false,
        authoritative_battle: false,
        storage,
      });
      const addr = await srv.start();
      const a = create_client(addr.port);
      const b = create_client(addr.port);

      try {
        await a.connect();
        await b.connect();

        a.send(`<System.Login msgID="1"><Username>${encode_text('Piloto')}</Username></System.Login>`);
        const id_a = extract_ticket(await a.next_message());
        b.send(`<System.Login msgID="1"><Username>${encode_text('[BOT]Dificil')}</Username></System.Login>`);
        const id_b = extract_ticket(await b.next_message());

        a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
        await a.next_message();
        b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
        await b.next_message();
        await a.next_message();

        a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('[BOT]Dificil')}"/><Chat>${encode_text('/system/desafio:Piloto')}</Chat></Room.Action>`);
        await b.next_message();
        const acc = '<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">[BOT]Dificil</font> aceitou seu desafio. Clique <a href="asfunction:jogar,[BOT]Dificil"><u>aqui</u></a> para jogar.</font>\n';
        b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Piloto')}"/><Chat>${encode_text(acc)}</Chat></Room.Action>`);
        await a.next_message();

        a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('[BOT]Dificil')}"/><Chat>${encode_text('/system/sendmoves:<jogada player="1" />')}</Chat></Room.Action>`);
        await b.next_message();
        b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Piloto')}"/><Chat>${encode_text('/system/sendmoves:<jogada player="2" />')}</Chat></Room.Action>`);
        await a.next_message();

        if (mode === 'won') {
          const won = '<font color="#ffffff" size="12">Batalha encerrada: Piloto derrotou [BOT]Dificil. A batalha durou 3 rounds.</font>\n';
          a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(won)}</Chat></Room.Action>`);
          await a.next_message();
          await b.next_message();
        } else if (mode === 'backtochat') {
          const back = '<font color="#ffffff" size="12">Piloto voltou para a sala.</font>\n';
          a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(back)}</Chat></Room.Action>`);
          await a.next_message();
          await b.next_message();
        }
      } finally {
        a.close();
        b.close();
        await srv.stop();
        await storage.close();
      }
    }

    await run_battle_on_server('won');
    // Simula reinício do servidor (nova instância create_server + create_storage) apontando para o mesmo Postgres
    await run_battle_on_server('backtochat');

    assert.equal(pg_pool.tables.battle_replays.length, 2);
    assert.deepEqual(
      pg_pool.tables.battle_replays.map((r) => r.battle_id),
      [1, 2],
      'battle_id deve continuar incrementando após reinício do servidor'
    );
    assert.equal(pg_pool.tables.battle_replays[0].winner, 'Piloto');
    assert.equal(pg_pool.tables.battle_replays[0].reason, 'battle_won');
    assert.equal(pg_pool.tables.battle_replays[0].rounds, 3);

    // Na 2ª batalha, Piloto voltou para o chat sem broadcast final -> [BOT]Dificil é registrado como vencedor (não NULL!)
    assert.equal(pg_pool.tables.battle_replays[1].winner, '[BOT]Dificil');
    assert.equal(pg_pool.tables.battle_replays[1].reason, 'backtochat');
    assert.equal(pg_pool.tables.battle_replays[1].rounds, 1);

    // 2) Testa race condition: flush em andamento quando close() é chamado + ordenação per-key em accounts.save + pool.on('error')
    let call_idx = 0;
    const slow_pool = create_stateful_pg_pool({
      query_delay_ms: 25,
      account_delay_fn: () => {
        call_idx += 1;
        // Primeira gravação é mais lenta que a segunda; sem fila per-key, a 1ª sobrescreveria a 2ª!
        return call_idx === 1 ? 40 : 5;
      },
    });
    const ad = create_postgres_adapter({ flush_interval_ms: 15 }, { pg_pool: slow_pool });
    await ad.init();

    // Evento 'error' em conexão ociosa não pode derrubar o processo
    assert.doesNotThrow(() => {
      slow_pool.emit('error', new Error('connection terminated unexpectedly'));
    });

    ad.accounts.save('Alice', {
      username: 'Alice',
      salt: 's',
      hash: 'h',
      created_at: '2026-12-25T00:00:00.000Z',
      stats: { wins: 1, losses: 0, draws: 0, streak: 1, best_streak: 1 },
    });
    ad.accounts.save('Alice', {
      username: 'Alice',
      salt: 's',
      hash: 'h',
      created_at: '2026-12-25T00:00:00.000Z',
      stats: { wins: 2, losses: 0, draws: 0, streak: 2, best_streak: 2 },
    });

    ad.replays.save({ battle_id: 10, room_id: 'Thorvarium2', result: { winner: 'Alice', reason: 'battle_won', rounds: 4 } });
    // Inicia flush assíncrono e chama close() enquanto a query ainda está em voo
    const flush_p = ad.flush();
    ad.replays.save({ battle_id: 11, room_id: 'Thorvarium2', result: { winner: 'Bob', reason: 'afinou', rounds: 2 } });
    await ad.close();
    await flush_p;

    assert.equal(slow_pool.is_ended(), true);
    assert.equal(slow_pool.tables.accounts.get('alice').stats.wins, 2);
    assert.deepEqual(
      slow_pool.tables.battle_replays.map((r) => r.battle_id),
      [10, 11]
    );
  });

  it('adapter file recupera último battle_id após reinício', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-st-bid-'));
    try {
      const st1 = create_storage({
        backend: 'file',
        replays_dir: path.join(tmp, 'replays'),
        accounts_storage: 'none',
        chat_history_storage: 'none',
        logs_storage: 'none',
      });
      await st1.init();
      assert.equal(await st1.replays.get_last_battle_id(), 0);
      st1.replays.save({ battle_id: 5, room_id: 'Thorvarium2', ended_at: '2026-12-25T10:00:00.000Z', result: { winner: 'A', reason: 'battle_won', rounds: 2 } });
      st1.replays.save({ battle_id: 8, room_id: 'Thorvarium2', ended_at: '2026-12-25T10:05:00.000Z', result: { winner: 'B', reason: 'afinou', rounds: 1 } });
      await st1.close();

      const st2 = create_storage({
        backend: 'file',
        replays_dir: path.join(tmp, 'replays'),
        accounts_storage: 'none',
        chat_history_storage: 'none',
        logs_storage: 'none',
      });
      await st2.init();
      assert.equal(await st2.replays.get_last_battle_id(), 8);
      await st2.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
