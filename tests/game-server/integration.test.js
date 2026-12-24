'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { create_server } = require('../../src/game-server/server.js');
const { encode_text, decode_hex } = require('../../src/shared/tools.js');

function create_test_client(port) {
  let socket = null;
  let buffer = Buffer.alloc(0);
  const queue = [];
  const waiters = [];
  let closed = false;

  function connect() {
    return new Promise((resolve, reject) => {
      socket = net.createConnection({ host: '127.0.0.1', port }, () => resolve());
      socket.on('error', (err) => {
        if (waiters.length === 0) return;
        const w = waiters.shift();
        clearTimeout(w.timer);
        w.reject(err);
      });
      socket.on('close', () => {
        closed = true;
      });
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        let idx = buffer.indexOf(0);
        while (idx !== -1) {
          const msg = buffer.subarray(0, idx).toString('latin1');
          buffer = buffer.subarray(idx + 1);
          if (waiters.length > 0) {
            const w = waiters.shift();
            clearTimeout(w.timer);
            w.resolve(msg);
          } else {
            queue.push(msg);
          }
          idx = buffer.indexOf(0);
        }
      });
      socket.once('error', reject);
    });
  }

  function send_raw(str) {
    socket.write(Buffer.from(str, 'latin1'));
  }

  function send(xml) {
    send_raw(xml + '\0');
  }

  function next_message(timeout_ms = 2000) {
    if (queue.length > 0) {
      return Promise.resolve(queue.shift());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timeout aguardando mensagem TCP (${timeout_ms}ms)`));
      }, timeout_ms);
      waiters.push({ resolve, reject, timer });
    });
  }

  function close() {
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
  }

  function is_closed() {
    return closed;
  }

  return { connect, send_raw, send, next_message, close, is_closed };
}

function extract_chat_text(room_action_xml) {
  const m = room_action_xml.match(/<Chat[^>]*>([0-9A-Fa-f]+)<\/Chat>/);
  assert.ok(m, `Chat binhex não encontrado em: ${room_action_xml}`);
  return decode_hex(m[1]);
}

function extract_ticket(accepted_xml) {
  const m = accepted_xml.match(/<Ticket>(\d+)<\/Ticket>/);
  assert.ok(m, `Ticket não encontrado em: ${accepted_xml}`);
  return m[1];
}

describe('Integração TCP do servidor Thorvarium', () => {
  let instance;
  let port;
  const open_clients = [];

  async function new_client() {
    const c = create_test_client(port);
    await c.connect();
    open_clients.push(c);
    return c;
  }

  beforeEach(async () => {
    instance = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      max_connections_per_ip: 5,
      trusted_proxy_ips: [],
      motd_enabled: false,
      authoritative_battle: false,
      max_packet_bytes: 1024,
      chat_rate_limit_max: 3,
      chat_rate_limit_window_ms: 5000,
      heartbeat_interval_ms: 60000,
      heartbeat_timeout_ms: 500,
    });
    const addr = await instance.start();
    port = addr.port;
  });

  afterEach(async () => {
    for (const c of open_clients.splice(0)) {
      c.close();
    }
    await instance.stop();
  });

  it('responde policy-file-request e trata fragmentação/concatenação TCP e XML malformado', async () => {
    const c = await new_client();

    // Mensagem fragmentada em 3 chunks
    c.send_raw('<policy-');
    c.send_raw('file-req');
    c.send_raw('uest/>\0');
    const policy = await c.next_message();
    assert.match(policy, /<cross-domain-policy>/);

    // XML malformado + XXE não derrubam o servidor
    c.send('<System.Login broken');
    assert.match(await c.next_message(), /<Exception /);

    c.send('<!DOCTYPE foo [<!ENTITY x "a">]><System.Login/>');
    assert.match(await c.next_message(), /<Exception /);

    // Duas mensagens concatenadas no mesmo pacote TCP (login + heartbeat)
    c.send_raw(
      `<System.Login msgID="1"><Username encoding="text/binhex">${encode_text('Jo\xe3o_1')}</Username></System.Login>\0` +
      `<System.Heartbeat/>\0`
    );
    const login_res = await c.next_message();
    assert.match(login_res, /<Accepted msgID="1">/);
    assert.ok(extract_ticket(login_res));
  });

  it('valida usernames (acentos, caracteres proibidos ×/÷, tamanho e duplicata case-insensitive)', async () => {
    const c1 = await new_client();
    const c2 = await new_client();

    // × (0xD7) deve ser rejeitado
    c1.send(`<System.Login msgID="1"><Username>${encode_text('A\xd7B')}</Username></System.Login>`);
    assert.match(await c1.next_message(), /reasonID="characters"/);

    // Nome muito grande
    c1.send(`<System.Login msgID="2"><Username>${encode_text('A'.repeat(33))}</Username></System.Login>`);
    assert.match(await c1.next_message(), /reasonID="size"/);

    // Login válido
    c1.send(`<System.Login msgID="3"><Username>${encode_text('Piloto')}</Username></System.Login>`);
    assert.match(await c1.next_message(), /<Accepted msgID="3">/);

    // Duplicata mudando maiúsculas/minúsculas
    c2.send(`<System.Login msgID="1"><Username>${encode_text('pIlOtO')}</Username></System.Login>`);
    assert.match(await c2.next_message(), /reasonID="username"/);
  });

  it('executa fluxo completo multiplayer (sala, chat+XSS, desafio, batalha, fim, playing, desconexão limpa)', async () => {
    const a = await new_client();
    const b = await new_client();
    const c = await new_client();

    a.send(`<System.Login msgID="1"><Username>${encode_text('Alice')}</Username></System.Login>`);
    const id_a = extract_ticket(await a.next_message());

    b.send(`<System.Login msgID="1"><Username>${encode_text('Bob')}</Username></System.Login>`);
    const id_b = extract_ticket(await b.next_message());

    c.send(`<System.Login msgID="1"><Username>${encode_text('Carol')}</Username></System.Login>`);
    const id_c = extract_ticket(await c.next_message());

    // Entrar na sala Thorvarium2
    a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
    const enter_a = await a.next_message();
    assert.match(enter_a, /<Accepted msgID="2"[^>]*roomCount="1"/);

    b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
    const enter_b = await b.next_message();
    const a_sees_b = await a.next_message();
    assert.match(enter_b, /<Accepted msgID="2"[^>]*roomCount="2"/);
    assert.match(a_sees_b, /<Room\.ParticipantEntered roomID="Thorvarium2" username="Bob"/);

    c.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_c}"/>`);
    await c.next_message();
    await a.next_message();
    await b.next_message();

    // Chat com XSS -> escapado para todos na sala
    const xss_chat = `<font size="12" color="#ffffff">[Alice]</font><font color="#cccccc"> <a href="asfunction:x">oi</a></font>\n`;
    a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(xss_chat)}</Chat></Room.Action>`);
    const chat_on_b = extract_chat_text(await b.next_message());
    await a.next_message();
    await c.next_message();
    assert.match(chat_on_b, /&lt;a href=&quot;asfunction:x&quot;&gt;oi&lt;\/a&gt;/);

    // Spoofing de sala deve ser bloqueado
    a.send(`<Room.Action roomID="OutraSala" clientID="${id_a}"><Chat>${encode_text(xss_chat)}</Chat></Room.Action>`);
    assert.match(await a.next_message(), /<Exception /);

    // Desafio Alice -> Bob
    a.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bob')}"/><Chat>${encode_text('/system/desafio:Alice')}</Chat></Room.Action>`
    );
    assert.equal(extract_chat_text(await b.next_message()), '/system/desafio:Alice');

    // Bob aceita desafio
    const acc_msg = `<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">Bob</font> aceitou seu desafio. Clique <a href="asfunction:jogar,Bob"><u>aqui</u></a> para jogar.</font> \n`;
    b.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Alice')}"/><Chat>${encode_text(acc_msg)}</Chat></Room.Action>`
    );
    assert.match(extract_chat_text(await a.next_message()), /aceitou seu desafio/);
    assert.equal(instance.store.battles.size, 1);

    // Carol desafia Bob enquanto Bob está em batalha -> Bob responde playing em MacRoman
    c.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_c}"><RecipientList user0="${encode_text('Bob')}"/><Chat>${encode_text('/system/desafio:Carol')}</Chat></Room.Action>`
    );
    assert.equal(extract_chat_text(await b.next_message()), '/system/desafio:Carol');

    const playing_mac = `<font color="#33ff00">O jogador <font size="12" color="#ffffff">Bob</font> est\x87 numa batalha com <font size="12" color="#ffffff">Alice</font> e n\x8bo pode aceitar seu desafio.</font> \n`;
    b.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Carol')}"/><Chat>${encode_text(playing_mac)}</Chat></Room.Action>`
    );
    assert.match(extract_chat_text(await c.next_message()), /est\x87 numa batalha com.*Alice/);

    // Gamestart + SendChoices + SendMoves + Recado
    a.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bob')}"/><Chat>${encode_text('/system/gamestart:Alice')}</Chat></Room.Action>`
    );
    assert.equal(extract_chat_text(await b.next_message()), '/system/gamestart:Alice');

    a.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bob')}"/><Chat>${encode_text('/system/sendchoices:<team><u id="1"/></team>')}</Chat></Room.Action>`
    );
    assert.equal(extract_chat_text(await b.next_message()), '/system/sendchoices:<team><u id="1"/></team>');

    a.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bob')}"/><Chat>${encode_text('/system/sendmoves:<moves><m id="1"/></moves>')}</Chat></Room.Action>`
    );
    assert.equal(extract_chat_text(await b.next_message()), '/system/sendmoves:<moves><m id="1"/></moves>');

    const rec_msg = '/system/recado:<font color="#0065FF">Alice - <b>boa!</b></font>\n\n';
    a.send(
      `<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Bob')}"/><Chat>${encode_text(rec_msg)}</Chat></Room.Action>`
    );
    assert.equal(
      extract_chat_text(await b.next_message()),
      '/system/recado:<font color="#0065FF">Alice - &lt;b&gt;boa!&lt;/b&gt;</font><BR>'
    );

    // Batalha encerrada -> encerra batalha no store e faz broadcast
    const won_msg = '<font color="#ffffff" size="12">Batalha encerrada: Alice derrotou Bob. A batalha durou 4 rounds.</font>\n';
    const won_out = '<font color="#ffffff" size="12">Batalha encerrada: Alice derrotou Bob. A batalha durou 4 rounds.</font><BR>';
    a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(won_msg)}</Chat></Room.Action>`);
    assert.equal(extract_chat_text(await a.next_message()), won_out);
    assert.equal(extract_chat_text(await b.next_message()), won_out);
    assert.equal(extract_chat_text(await c.next_message()), won_out);
    assert.equal(instance.store.battles.size, 0);

    // Desconexão abrupta de Alice notifica Bob e Carol e limpa estado
    a.close();
    assert.match(await b.next_message(), /<Room\.ParticipantExited roomID="Thorvarium2" username="Alice"/);
    assert.match(await c.next_message(), /<Room\.ParticipantExited roomID="Thorvarium2" username="Alice"/);
    assert.equal(instance.store.get_user_by_username('Alice'), null);
  });

  it('aplica rate limit no chat, heartbeat/timeout e limite de tamanho de pacote', async () => {
    const a = await new_client();
    a.send(`<System.Login msgID="1"><Username>${encode_text('Spammer')}</Username></System.Login>`);
    const id_a = extract_ticket(await a.next_message());
    a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
    await a.next_message();

    // 3 mensagens passam (chat_rate_limit_max = 3), a 4ª retorna rate_limit
    const chat_msg = `<font size="12" color="#ffffff">[Spammer]</font><font color="#cccccc"> oi</font>\n`;
    for (let i = 0; i < 3; i++) {
      a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(chat_msg)}</Chat></Room.Action>`);
      assert.match(await a.next_message(), /<Room\.Action /);
    }
    a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><Chat>${encode_text(chat_msg)}</Chat></Room.Action>`);
    assert.match(await a.next_message(), /reasonID="rate_limit"/);

    // Heartbeat ativo envia <System.Heartbeat/>
    instance.run_heartbeat_tick(Date.now());
    assert.equal(await a.next_message(), '<System.Heartbeat/>');

    // Timeout de inatividade desconecta cliente zumbi
    instance.run_heartbeat_tick(Date.now() + 2000);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(instance.store.get_user_by_username('Spammer'), null);

    // Pacote acima de max_packet_bytes (1024) desconecta sem derrubar servidor
    const abuser = await new_client();
    abuser.send_raw('X'.repeat(2048));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(abuser.is_closed(), true);
  });

  it('trata Room.Exit, System.Logout, refused, afinou e limite de conexões por IP', async () => {
    const a = await new_client();
    const b = await new_client();

    a.send(`<System.Login msgID="1"><Username>${encode_text('Alpha')}</Username></System.Login>`);
    const id_a = extract_ticket(await a.next_message());
    b.send(`<System.Login msgID="1"><Username>${encode_text('Beta')}</Username></System.Login>`);
    const id_b = extract_ticket(await b.next_message());

    a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
    await a.next_message();
    b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
    await b.next_message();
    await a.next_message();

    // Desafio + recusa limpa challenge
    a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Beta')}"/><Chat>${encode_text('/system/desafio:Alpha')}</Chat></Room.Action>`);
    await b.next_message();
    const ref_msg = `<font color="#33ff00">O jogador <font size="12" color="#ffffff">Beta</font> recusou seu desafio.</font> \n`;
    b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Alpha')}"/><Chat>${encode_text(ref_msg)}</Chat></Room.Action>`);
    assert.match(extract_chat_text(await a.next_message()), /recusou seu desafio/);
    assert.equal(instance.store.challenges.size, 0);

    // Novo desafio + aceite + afinou envia "/system/afinou:" exato e encerra batalha
    a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Beta')}"/><Chat>${encode_text('/system/desafio:Alpha')}</Chat></Room.Action>`);
    await b.next_message();
    const acc_msg = `<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">Beta</font> aceitou seu desafio. Clique <a href="asfunction:jogar,Beta"><u>aqui</u></a> para jogar.</font> \n`;
    b.send(`<Room.Action roomID="Thorvarium2" clientID="${id_b}"><RecipientList user0="${encode_text('Alpha')}"/><Chat>${encode_text(acc_msg)}</Chat></Room.Action>`);
    await a.next_message();
    assert.equal(instance.store.battles.size, 1);

    a.send(`<Room.Action roomID="Thorvarium2" clientID="${id_a}"><RecipientList user0="${encode_text('Beta')}"/><Chat>${encode_text('/system/afinou:')}</Chat></Room.Action>`);
    assert.equal(extract_chat_text(await b.next_message()), '/system/afinou:');
    assert.equal(instance.store.battles.size, 0);

    // Room.Exit avisa Alpha e retorna roomCount atualizado
    b.send(`<Room.Exit msgID="3" roomID="Thorvarium2" clientID="${id_b}"/>`);
    assert.match(await b.next_message(), /<Accepted msgID="3"[^>]*roomCount="1"/);
    assert.match(await a.next_message(), /<Room\.ParticipantExited roomID="Thorvarium2" username="Beta"/);

    // Beta volta e faz System.Logout direto (sem Room.Exit) -> Alpha ainda recebe ParticipantExited
    b.send(`<Room.Enter msgID="4" roomID="Thorvarium2" clientID="${id_b}"/>`);
    await b.next_message();
    await a.next_message();
    b.send(`<System.Logout msgID="5" clientID="${id_b}"/>`);
    assert.match(await b.next_message(), /<Accepted msgID="5"\/>/);
    assert.match(await a.next_message(), /<Room\.ParticipantExited roomID="Thorvarium2" username="Beta"/);

    // Limite de conexões por IP (max_connections_per_ip = 5; já temos a e b = 2)
    const c3 = await new_client();
    const c4 = await new_client();
    const c5 = await new_client();
    const c6 = await new_client();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(c5.is_closed(), false);
    assert.equal(c6.is_closed(), true);
    c3.close();
    c4.close();
    c5.close();
  });

  it('bloqueia nomes reservados no login e desconecta IPs banidos', async () => {
    const c = await new_client();
    c.send(`<System.Login msgID="1"><Username>${encode_text('Admin')}</Username></System.Login>`);
    assert.match(await c.next_message(), /<Rejected msgID="1"[^>]*reasonID="reserved"/);

    const banned_srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      banned_ips: ['127.0.0.1'],
    });
    const banned_addr = await banned_srv.start();
    try {
      const blocked = create_test_client(banned_addr.port);
      await blocked.connect();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(blocked.is_closed(), true);
    } finally {
      await banned_srv.stop();
    }
  });
});
