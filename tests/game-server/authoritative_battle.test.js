'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { create_server } = require('../../src/game-server/server.js');
const { encode_text, decode_hex } = require('../../src/shared/tools.js');
const { WEAPONS, build_choices_xml, build_moves_xml, SPAWN_POSITIONS } = require('../../src/bots/game_data.js');

function connect_client(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const queue = [];
    const waiters = [];
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      let idx = buffer.indexOf('\0');
      while (idx !== -1) {
        const msg = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (msg.length > 0) {
          if (waiters.length > 0) {
            waiters.shift().resolve(msg);
          } else {
            queue.push(msg);
          }
        }
        idx = buffer.indexOf('\0');
      }
    });

    socket.on('connect', () => {
      resolve({
        socket,
        send(xml) {
          socket.write(`${xml}\0`, 'latin1');
        },
        next_message(timeout_ms = 2000) {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timeout esperando mensagem do servidor')), timeout_ms);
            waiters.push({
              resolve(m) {
                clearTimeout(timer);
                res(m);
              },
            });
          });
        },
        async collect_messages(count, timeout_ms = 2000) {
          const out = [];
          for (let i = 0; i < count; i += 1) {
            out.push(await this.next_message(timeout_ms));
          }
          return out;
        },
        close() {
          socket.destroy();
        },
      });
    });

    socket.on('error', reject);
  });
}

function extract_chat(xml) {
  const m = xml.match(/<Chat[^>]*>([0-9a-fA-F]+)<\/Chat>/);
  return m ? decode_hex(m[1]) : null;
}

async function login_and_enter(client, username, room = 'Thorvarium2') {
  client.send(`<System.Login msgID="1"><Username>${encode_text(username)}</Username></System.Login>`);
  const login_res = await client.next_message();
  const id = login_res.match(/<Ticket>(\d+)<\/Ticket>/)[1];
  client.send(`<Room.Enter msgID="2" roomID="${room}" clientID="${id}"/>`);
  await client.next_message(); // Room.Enter Accepted
  return id;
}

async function start_match(a, id_a, name_a, b, id_b, name_b) {
  a.send(
    `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text(name_b)}"/><Chat>${encode_text(`/system/desafio:${name_a}`)}</Chat></Room.Action>`
  );
  await b.next_message();

  const acc = `<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">${name_b}</font> aceitou seu desafio. Clique <a href="asfunction:jogar,${name_b}"><u>aqui</u></a> para jogar.</font>\n`;
  b.send(
    `<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text(name_a)}"/><Chat>${encode_text(acc)}</Chat></Room.Action>`
  );
  await a.next_message();
}

describe('game-server: arbitragem autoritativa de batalhas (Thorvarium2)', () => {
  it('aborta batalha, envia motivo + /system/afinou: e protege /rank ao receber <choices> inválido', async () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thor-auth-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      record_battles: true,
      replays_dir: tmp_dir,
      accounts_file: path.join(tmp_dir, 'accounts.json'),
    });
    const addr = await srv.start();
    const a = await connect_client(addr.port);
    const b = await connect_client(addr.port);

    try {
      const id_a = await login_and_enter(a, 'Cheater');
      const id_b = await login_and_enter(b, 'Honesto');
      await a.next_message(); // Participant.Entered

      await start_match(a, id_a, 'Cheater', b, id_b, 'Honesto');

      // Cheater envia modelo de nave inválido (n1="99")
      const bad_choices = '<choices equipe="1" raca="1" cenario="0" n1="99" n2="1" n3="1" n1a1="1" n1a2="2" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />';
      a.send(
        `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Honesto')}"/><Chat>${encode_text(`/system/sendchoices:${bad_choices}`)}</Chat></Room.Action>`
      );

      const msgs_a = (await a.collect_messages(2)).map(extract_chat);
      const msgs_b = (await b.collect_messages(2)).map(extract_chat);

      assert.equal(msgs_a[0], '/system/afinou:');
      assert.match(msgs_a[1], /Batalha encerrada \(invalid_ship_model\)/);
      assert.equal(msgs_b[0], '/system/afinou:');
      assert.match(msgs_b[1], /Batalha encerrada \(invalid_ship_model\)/);
      assert.equal(srv.store.get_battle_for_user(Number(id_a)), null);
      assert.equal(srv.stats.get_player('Cheater').games, 0);
      assert.equal(srv.stats.get_player('Honesto').games, 0);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });

  it('aborta batalha ao detectar movimento ilegal (speed_exceeded) em <jogada>', async () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thor-auth-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      accounts_file: path.join(tmp_dir, 'accounts.json'),
    });
    const addr = await srv.start();
    const a = await connect_client(addr.port);
    const b = await connect_client(addr.port);

    try {
      const id_a = await login_and_enter(a, 'SpeedHack');
      const id_b = await login_and_enter(b, 'Alvo');
      await a.next_message();

      await start_match(a, id_a, 'SpeedHack', b, id_b, 'Alvo');

      const ships = [
        { model: 5, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
        { model: 5, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
        { model: 5, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
      ];
      const sc = { cenario: 0, asteroids: [], black_hole: null };
      const c1 = build_choices_xml({ equipe: 1, raca: 1, scenario: sc, ships });
      const c2 = build_choices_xml({ equipe: 2, raca: 2, scenario: sc, ships });

      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Alvo')}"/><Chat>${encode_text(`/system/sendchoices:${c1}`)}</Chat></Room.Action>`);
      await b.next_message();
      b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('SpeedHack')}"/><Chat>${encode_text(`/system/sendchoices:${c2}`)}</Chat></Room.Action>`);
      await a.next_message();

      // Nave 1 (modelo 5, speed=120) tenta teleportar 400px
      const bad_moves = build_moves_xml({
        player: 1,
        moves: [
          { ship_id: 1, x: SPAWN_POSITIONS[1].x + 400, y: SPAWN_POSITIONS[1].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
          { ship_id: 2, x: SPAWN_POSITIONS[2].x, y: SPAWN_POSITIONS[2].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
          { ship_id: 3, x: SPAWN_POSITIONS[3].x, y: SPAWN_POSITIONS[3].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
        ],
      });
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Alvo')}"/><Chat>${encode_text(`/system/sendmoves:${bad_moves}`)}</Chat></Room.Action>`);

      const msgs_a = (await a.collect_messages(2)).map(extract_chat);
      const msgs_b = (await b.collect_messages(2)).map(extract_chat);
      assert.equal(msgs_a[0], '/system/afinou:');
      assert.match(msgs_a[1], /speed_exceeded/);
      assert.equal(msgs_b[0], '/system/afinou:');
      assert.match(msgs_b[1], /speed_exceeded/);
      assert.equal(srv.store.get_battle_for_user(Number(id_a)), null);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });

  it('bloqueia battle_won forjado, aborta batalha e não grava no /rank', async () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thor-auth-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      accounts_file: path.join(tmp_dir, 'accounts.json'),
    });
    const addr = await srv.start();
    const a = await connect_client(addr.port);
    const b = await connect_client(addr.port);

    try {
      const id_a = await login_and_enter(a, 'Falsario');
      const id_b = await login_and_enter(b, 'Vitima');
      await a.next_message();

      await start_match(a, id_a, 'Falsario', b, id_b, 'Vitima');

      // Falsario declara vitória sem nem jogar
      const fake_win = `<font color="#ffffff" size="12">Batalha encerrada: Falsario derrotou Vitima. A batalha durou 1 rounds.</font>\n`;
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Falsario')}" user1="${encode_text('Vitima')}"/><Chat>${encode_text(fake_win)}</Chat></Room.Action>`);

      const msgs_a = (await a.collect_messages(2)).map(extract_chat);
      const msgs_b = (await b.collect_messages(2)).map(extract_chat);
      assert.equal(msgs_a[0], '/system/afinou:');
      assert.match(msgs_a[1], /result_mismatch/);
      assert.equal(msgs_b[0], '/system/afinou:');
      assert.match(msgs_b[1], /result_mismatch/);
      assert.equal(srv.stats.get_player('Falsario').wins, 0);
      assert.equal(srv.stats.get_player('Vitima').losses, 0);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });

  it('valida batalhas autoritativamente nas salas 1.2 (thorvarium) e 1.3 (Thorvarium)', async () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thor-auth-v1-'));
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      accounts_file: path.join(tmp_dir, 'accounts.json'),
    });
    const addr = await srv.start();
    const a = await connect_client(addr.port);
    const b = await connect_client(addr.port);

    try {
      const id_a = await login_and_enter(a, 'Retro1', 'Thorvarium');
      const id_b = await login_and_enter(b, 'Retro2', 'Thorvarium');
      await a.next_message();

      a.send(`<Room.Action roomID="Thorvarium" clientID="${id_a}"><RecipientList user0="${encode_text('Retro2')}"/><Chat>${encode_text('/system/desafio:Retro1')}</Chat></Room.Action>`);
      await b.next_message();
      const acc = `<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">Retro2</font> aceitou seu desafio. Clique <a href="asfunction:jogar,Retro2"><u>aqui</u></a> para jogar.</font>\n`;
      b.send(`<Room.Action roomID="Thorvarium" clientID="${id_b}"><RecipientList user0="${encode_text('Retro1')}"/><Chat>${encode_text(acc)}</Chat></Room.Action>`);
      await a.next_message();

      // Choices v1 válido (sem raca/cenario, arma 4 = mina)
      const c1 = '<choices equipe="1" n1="3" n2="3" n3="3" n1a1="4" n1a2="1" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />';
      a.send(`<Room.Action roomID="Thorvarium" clientID="${id_a}"><RecipientList user0="${encode_text('Retro2')}"/><Chat>${encode_text(`/system/sendchoices:${c1}`)}</Chat></Room.Action>`);
      assert.equal(extract_chat(await b.next_message()), `/system/sendchoices:${c1}`);

      // Retro2 tenta usar arma 8 (Granada, inexistente na 1.3) -> abortado
      const bad_c2 = '<choices equipe="2" n1="3" n2="3" n3="3" n1a1="8" n1a2="1" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />';
      b.send(`<Room.Action roomID="Thorvarium" clientID="${id_b}"><RecipientList user0="${encode_text('Retro1')}"/><Chat>${encode_text(`/system/sendchoices:${bad_c2}`)}</Chat></Room.Action>`);
      const msgs_b = (await b.collect_messages(2)).map(extract_chat);
      const msgs_a = (await a.collect_messages(2)).map(extract_chat);
      assert.equal(msgs_b[0], '/system/afinou:');
      assert.match(msgs_b[1], /invalid_weapon/);
      assert.equal(msgs_a[0], '/system/afinou:');
      assert.match(msgs_a[1], /invalid_weapon/);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });

  it('AUTHORITATIVE_MODE=audit registra violação e snapshot no replay sem encerrar a batalha', async () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thor-audit-'));
    const replays_dir = path.join(tmp_dir, 'replays');
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      record_battles: true,
      replays_dir,
      authoritative_mode: 'audit',
      accounts_file: path.join(tmp_dir, 'accounts.json'),
    });
    const addr = await srv.start();
    const a = await connect_client(addr.port);
    const b = await connect_client(addr.port);

    try {
      const id_a = await login_and_enter(a, 'Audit1');
      const id_b = await login_and_enter(b, 'Audit2');
      await a.next_message();

      await start_match(a, id_a, 'Audit1', b, id_b, 'Audit2');

      const bad_choices = '<choices equipe="1" raca="1" cenario="0" n1="99" n2="1" n3="1" n1a1="1" n1a2="2" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />';
      a.send(
        `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Audit2')}"/><Chat>${encode_text(`/system/sendchoices:${bad_choices}`)}</Chat></Room.Action>`
      );

      // Em modo audit, o payload é encaminhado normalmente e a batalha continua ativa
      const forwarded = extract_chat(await b.next_message());
      assert.equal(forwarded, `/system/sendchoices:${bad_choices}`);
      assert.ok(srv.store.get_battle_for_user(Number(id_a)));

      // Encerra batalha para flush do replay e verifica violação gravada
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Audit2')}"/><Chat>${encode_text('/system/afinou:')}</Chat></Room.Action>`);
      await b.next_message();
      await new Promise((r) => setTimeout(r, 30));

      const files = fs.readdirSync(replays_dir).filter((f) => f.endsWith('.jsonl'));
      assert.equal(files.length, 1);
      const record = JSON.parse(fs.readFileSync(path.join(replays_dir, files[0]), 'utf8').trim());
      assert.equal(record.violations.length, 1);
      assert.equal(record.violations[0].code, 'invalid_ship_model');
      assert.equal(record.violations[0].xml, bad_choices);
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });

  it('AUTHORITATIVE_MODE=balanced: violações soft (EMP/desync leve) registram no replay sem derrubar partida; duplicados são ignorados', async () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thor-balanced-'));
    const replays_dir = path.join(tmp_dir, 'replays');
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      record_battles: true,
      replays_dir,
      authoritative_mode: 'balanced',
      accounts_file: path.join(tmp_dir, 'accounts.json'),
    });
    const addr = await srv.start();
    const a = await connect_client(addr.port);
    const b = await connect_client(addr.port);

    try {
      const id_a = await login_and_enter(a, 'Bal1');
      const id_b = await login_and_enter(b, 'Bal2');
      await a.next_message();

      await start_match(a, id_a, 'Bal1', b, id_b, 'Bal2');

      const ships = [
        { model: 5, arma1: WEAPONS.EMP, arma2: WEAPONS.LASER },
        { model: 5, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
        { model: 5, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
      ];
      const sc = { cenario: 0, asteroids: [], black_hole: null };
      const c1 = build_choices_xml({ equipe: 1, raca: 1, scenario: sc, ships });
      const c2 = build_choices_xml({ equipe: 2, raca: 2, scenario: sc, ships });

      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bal2')}"/><Chat>${encode_text(`/system/sendchoices:${c1}`)}</Chat></Room.Action>`);
      await b.next_message();
      // sendchoices duplicado do mesmo time deve ser ignorado silenciosamente (não corrompe nem derruba)
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bal2')}"/><Chat>${encode_text(`/system/sendchoices:${c1}`)}</Chat></Room.Action>`);
      b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Bal1')}"/><Chat>${encode_text(`/system/sendchoices:${c2}`)}</Chat></Room.Action>`);
      await a.next_message();

      // Round 1: Nave 1 dispara EMP (fica disabled); sendmoves duplicado de P1 é ignorado
      const m1_r1 = build_moves_xml({
        player: 1,
        moves: [
          { ship_id: 1, x: SPAWN_POSITIONS[1].x + 20, y: SPAWN_POSITIONS[1].y, rotation: 0, arma: WEAPONS.EMP, tx: 0, ty: 0 },
          { ship_id: 2, x: SPAWN_POSITIONS[2].x, y: SPAWN_POSITIONS[2].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
          { ship_id: 3, x: SPAWN_POSITIONS[3].x, y: SPAWN_POSITIONS[3].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
        ],
      });
      const m2_r1 = build_moves_xml({
        player: 2,
        moves: [4, 5, 6].map((id) => ({ ship_id: id, x: SPAWN_POSITIONS[id].x, y: SPAWN_POSITIONS[id].y, rotation: 0, arma: 0, tx: 0, ty: 0 })),
      });
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bal2')}"/><Chat>${encode_text(`/system/sendmoves:${m1_r1}`)}</Chat></Room.Action>`);
      assert.equal(extract_chat(await b.next_message()), `/system/sendmoves:${m1_r1}`);
      // Duplicado no mesmo turno: ignorado
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bal2')}"/><Chat>${encode_text(`/system/sendmoves:${m1_r1}`)}</Chat></Room.Action>`);
      b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Bal1')}"/><Chat>${encode_text(`/system/sendmoves:${m2_r1}`)}</Chat></Room.Action>`);
      assert.equal(extract_chat(await a.next_message()), `/system/sendmoves:${m2_r1}`);

      // Round 2: violação SOFT (desync de EMP: nave 1 move +15px) -> em balanced NÃO derruba, mas grava violação
      const soft_m1_r2 = build_moves_xml({
        player: 1,
        moves: [
          { ship_id: 1, x: SPAWN_POSITIONS[1].x + 35, y: SPAWN_POSITIONS[1].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
          { ship_id: 2, x: SPAWN_POSITIONS[2].x, y: SPAWN_POSITIONS[2].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
          { ship_id: 3, x: SPAWN_POSITIONS[3].x, y: SPAWN_POSITIONS[3].y, rotation: 0, arma: 0, tx: 0, ty: 0 },
        ],
      });
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bal2')}"/><Chat>${encode_text(`/system/sendmoves:${soft_m1_r2}`)}</Chat></Room.Action>`);
      assert.equal(extract_chat(await b.next_message()), `/system/sendmoves:${soft_m1_r2}`);
      assert.ok(srv.store.get_battle_for_user(Number(id_a)), 'Batalha deve continuar viva após violação soft');

      // Encerra e verifica que a violação soft foi gravada no replay
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bal2')}"/><Chat>${encode_text('/system/afinou:')}</Chat></Room.Action>`);
      await b.next_message();
      await new Promise((r) => setTimeout(r, 30));

      const files = fs.readdirSync(replays_dir).filter((f) => f.endsWith('.jsonl'));
      const record = JSON.parse(fs.readFileSync(path.join(replays_dir, files[0]), 'utf8').trim());
      assert.equal(record.violations.length, 1);
      assert.equal(record.violations[0].code, 'disabled_ship_acted');
    } finally {
      a.close();
      b.close();
      await srv.stop();
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });
});
