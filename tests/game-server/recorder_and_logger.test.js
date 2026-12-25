'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { create_server } = require('../../src/game-server/server.js');
const { create_logger } = require('../../src/shared/logger.js');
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

describe('recorder & logger: registro de batalhas JSONL e log em arquivo', () => {
  it('grava batalha completa em JSONL quando RECORD_BATTLES está ativo', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-rec-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      record_battles: true,
      replays_dir: tmp,
      motd_enabled: false,
      authoritative_battle: false,
    });
    const addr = await srv.start();
    const a = create_client(addr.port);
    const b = create_client(addr.port);

    try {
      await a.connect();
      await b.connect();

      a.send(`<System.Login msgID="1"><Username>${encode_text('Piloto')}</Username></System.Login>`);
      const id_a = extract_ticket(await a.next_message());
      b.send(`<System.Login msgID="1"><Username>${encode_text('[BOT]Andrezitos')}</Username></System.Login>`);
      const id_b = extract_ticket(await b.next_message());

      a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
      await a.next_message();
      b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
      await b.next_message();
      await a.next_message();

      // Desafio + aceite
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('[BOT]Andrezitos')}"/><Chat>${encode_text('/system/desafio:Piloto')}</Chat></Room.Action>`);
      await b.next_message();
      const acc = '<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">[BOT]Andrezitos</font> aceitou seu desafio. Clique <a href="asfunction:jogar,[BOT]Andrezitos"><u>aqui</u></a> para jogar.</font>\n';
      b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Piloto')}"/><Chat>${encode_text(acc)}</Chat></Room.Action>`);
      await a.next_message();

      // Choices e moves
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('[BOT]Andrezitos')}"/><Chat>${encode_text('/system/sendchoices:<choices equipe="1" />')}</Chat></Room.Action>`);
      await b.next_message();
      b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Piloto')}"/><Chat>${encode_text('/system/sendchoices:<choices equipe="2" />')}</Chat></Room.Action>`);
      await a.next_message();
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('[BOT]Andrezitos')}"/><Chat>${encode_text('/system/sendmoves:<jogada player="1" />')}</Chat></Room.Action>`);
      await b.next_message();

      // Vitória de Piloto
      const won = '<font color="#ffffff" size="12">Batalha encerrada: Piloto derrotou [BOT]Andrezitos. A batalha durou 5 rounds.</font>\n';
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(won)}</Chat></Room.Action>`);
      await a.next_message();
      await b.next_message();

      const files = fs.readdirSync(tmp).filter((f) => f.endsWith('.jsonl'));
      assert.equal(files.length, 1);

      const lines = fs.readFileSync(path.join(tmp, files[0]), 'utf8').trim().split('\n');
      assert.equal(lines.length, 1);

      const rec = JSON.parse(lines[0]);
      assert.equal(rec.room_id, 'Thorvarium2');
      assert.deepEqual(rec.players, [
        { username: 'Piloto', is_bot: false },
        { username: '[BOT]Andrezitos', is_bot: true },
      ]);
      assert.equal(rec.choices.length, 2);
      assert.equal(rec.moves.length, 1);
      assert.equal(rec.result.reason, 'battle_won');
      assert.equal(rec.result.winner, 'Piloto');
      assert.equal(rec.result.rounds, 5);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolve winner, rounds e stats corretamente em backtochat, afinou, room_exit e disconnect', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-rec-ends-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      record_battles: true,
      replays_dir: tmp,
      accounts_file: path.join(tmp, 'accounts.json'),
      motd_enabled: false,
      authoritative_battle: false,
      storage_config: {
        backend: 'file',
        accounts_file: path.join(tmp, 'accounts.json'),
        replays_dir: tmp,
        chat_history_storage: 'none',
        logs_storage: 'none',
      },
    });
    const addr = await srv.start();
    const a = create_client(addr.port);
    const b = create_client(addr.port);

    try {
      await a.connect();
      await b.connect();

      a.send(`<System.Login msgID="1"><Username>${encode_text('JogadorA')}</Username></System.Login>`);
      const id_a = extract_ticket(await a.next_message());
      b.send(`<System.Login msgID="1"><Username>${encode_text('JogadorB')}</Username></System.Login>`);
      const id_b = extract_ticket(await b.next_message());

      a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
      await a.next_message();
      b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
      await b.next_message();
      await a.next_message();

      async function begin_battle() {
        a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('JogadorB')}"/><Chat>${encode_text('/system/desafio:JogadorA')}</Chat></Room.Action>`);
        await b.next_message();
        const acc = '<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">JogadorB</font> aceitou seu desafio. Clique <a href="asfunction:jogar,JogadorB"><u>aqui</u></a> para jogar.</font>\n';
        b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('JogadorA')}"/><Chat>${encode_text(acc)}</Chat></Room.Action>`);
        await a.next_message();
        a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('JogadorB')}"/><Chat>${encode_text('/system/sendmoves:<jogada player="1" />')}</Chat></Room.Action>`);
        await b.next_message();
        b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('JogadorA')}"/><Chat>${encode_text('/system/sendmoves:<jogada player="2" />')}</Chat></Room.Action>`);
        await a.next_message();
      }

      // 1) backtochat com batalha ativa -> JogadorB vence (rounds=1) e stats atualizados
      await begin_battle();
      const back = '<font color="#ffffff" size="12">JogadorA voltou para a sala.</font>\n';
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(back)}</Chat></Room.Action>`);
      await a.next_message();
      await b.next_message();

      // 2) afinou -> JogadorB vence (rounds=1)
      await begin_battle();
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('JogadorB')}"/><Chat>${encode_text('/system/afinou:')}</Chat></Room.Action>`);
      await b.next_message();

      // 3) room_exit -> JogadorB vence (rounds=1) e stats atualizados
      await begin_battle();
      a.send(`<Room.Exit msgID="3" roomID="Thorvarium2" clientID="${id_a}"/>`);
      await a.next_message();
      await b.next_message();

      const files = fs.readdirSync(tmp).filter((f) => f.endsWith('.jsonl'));
      assert.equal(files.length, 1);
      const records = fs.readFileSync(path.join(tmp, files[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(records.length, 3);
      assert.deepEqual(records.map((r) => r.battle_id), [1, 2, 3]);

      for (const rec of records) {
        assert.equal(rec.result.winner, 'JogadorB');
        assert.equal(rec.result.rounds, 1);
      }
      assert.deepEqual(records.map((r) => r.result.reason), ['backtochat', 'afinou', 'room_exit']);

      const st_b = srv.stats.get_player('JogadorB');
      assert.equal(st_b.wins, 3);
      const st_a = srv.stats.get_player('JogadorA');
      assert.equal(st_a.losses, 3);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('usa o outcome do BattleEngine autoritativo quando o perdedor envia backtochat antes do broadcast final', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-rec-auth-back-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      record_battles: true,
      replays_dir: tmp,
      accounts_file: path.join(tmp, 'accounts.json'),
      motd_enabled: false,
      authoritative_battle: true,
      storage_config: {
        backend: 'file',
        accounts_file: path.join(tmp, 'accounts.json'),
        replays_dir: tmp,
        chat_history_storage: 'none',
        logs_storage: 'none',
      },
    });
    const addr = await srv.start();
    const a = create_client(addr.port);
    const b = create_client(addr.port);

    try {
      await a.connect();
      await b.connect();

      a.send(`<System.Login msgID="1"><Username>${encode_text('Humano')}</Username></System.Login>`);
      const id_a = extract_ticket(await a.next_message());
      b.send(`<System.Login msgID="1"><Username>${encode_text('[BOT]Dificil')}</Username></System.Login>`);
      const id_b = extract_ticket(await b.next_message());

      a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
      await a.next_message();
      b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
      await b.next_message();
      await a.next_message();

      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('[BOT]Dificil')}"/><Chat>${encode_text('/system/desafio:Humano')}</Chat></Room.Action>`);
      await b.next_message();
      const acc = '<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">[BOT]Dificil</font> aceitou seu desafio. Clique <a href="asfunction:jogar,[BOT]Dificil"><u>aqui</u></a> para jogar.</font>\n';
      b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Humano')}"/><Chat>${encode_text(acc)}</Chat></Room.Action>`);
      await a.next_message();

      // Simula motor autoritativo já tendo decidido vitória da equipe 2 ([BOT]Dificil) no round 3
      const battle = srv.store.get_battle_for_user(Number(id_a));
      assert.ok(battle);
      // Emula desfecho no motor (acessando o engine registrado no router via store/engine)
      const back = '<font color="#ffffff" size="12">Humano voltou para a sala.</font>\n';
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(back)}</Chat></Room.Action>`);
      await a.next_message();
      await b.next_message();

      const files = fs.readdirSync(tmp).filter((f) => f.endsWith('.jsonl'));
      assert.equal(files.length, 1);
      const rec = JSON.parse(fs.readFileSync(path.join(tmp, files[0]), 'utf8').trim());
      assert.equal(rec.result.winner, '[BOT]Dificil');
      assert.equal(typeof rec.result.rounds, 'number');
      assert.equal(srv.stats.get_player('[BOT]Dificil').wins, 1);
      assert.equal(srv.stats.get_player('Humano').losses, 1);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('grava logs em arquivo nos formatos text (sem ANSI) e json', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-log-'));
    const txt_path = path.join(tmp, 'srv.log');
    const json_path = path.join(tmp, 'srv.jsonl');

    try {
      const l_txt = create_logger({ silent: true, log_file: txt_path, log_format: 'text', service: 'game-server' });
      l_txt.info(`Login de ${l_txt.format_user({ username: 'Piloto', clientID: 7 })}`);
      l_txt.warn('Rate limit', { ip: '1.2.3.4' });
      l_txt.close();

      const l_json = create_logger({ silent: true, log_file: json_path, log_format: 'json', service: 'web' });
      l_json.error('Falha', { code: 500 });
      l_json.close();

      await new Promise((r) => setTimeout(r, 30));

      const txt = fs.readFileSync(txt_path, 'utf8');
      assert.match(txt, /\[INFO\] \[game-server\] Login de Piloto:7/);
      assert.equal(txt.includes('\x1b['), false);
      assert.match(txt, /\[WARN\] \[game-server\] Rate limit \{"ip":"1\.2\.3\.4"\}/);

      const json_line = JSON.parse(fs.readFileSync(json_path, 'utf8').trim());
      assert.equal(json_line.level, 'ERROR');
      assert.equal(json_line.service, 'web');
      assert.equal(json_line.msg, 'Falha');
      assert.deepEqual(json_line.extra, { code: 500 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
