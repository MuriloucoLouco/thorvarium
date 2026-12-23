'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { create_store } = require('../../src/game-server/state/store.js');
const { parse_message } = require('../../src/game-server/chat.js');

describe('chat_parser: whitelist estrita e compatibilidade 1.2/1.3/2.0b', () => {
  let store;
  let alice;
  let bob;
  let carol;
  const config = { max_chat_length: 100, max_battle_payload_length: 4096 };

  beforeEach(() => {
    store = create_store();
    alice = store.create_user('Alice', { id: 1 }).user;
    bob = store.create_user('Bob', { id: 2 }).user;
    carol = store.create_user('Carol', { id: 3 }).user;
    store.enter_room(alice.clientID, 'Thorvarium2');
    store.enter_room(bob.clientID, 'Thorvarium2');
    store.enter_room(carol.clientID, 'Thorvarium2');
  });

  it('rejeita comandos desconhecidos, spoofing e HTML arbitrário (whitelist estrita)', () => {
    const room = store.get_room_users('Thorvarium2');
    assert.equal(parse_message('/system/hack:123', alice, room, { store, config }).error, true);
    assert.equal(parse_message('<a href="asfunction:hack">clique</a>', alice, room, { store, config }).error, true);
    assert.equal(
      parse_message('<font size="12" color="#ffffff">[Bob]</font><font color="#cccccc"> sou o bob</font>\n', alice, room, { store, config }).error,
      true
    );
    assert.equal(parse_message('/system/desafio:Bob', alice, [bob], { store, config }).error, true);
    assert.equal(parse_message('/system/desafio:Alice', alice, [alice], { store, config }).error, true);
    assert.equal(parse_message('/system/sendmoves:<m/>', alice, [bob], { store, config }).error, true);
  });

  it('valida chat e escapa XSS corretamente', () => {
    const room = store.get_room_users('Thorvarium2');
    const msg = '<font size="12" color="#ffffff">[Alice]</font><font color="#cccccc"> <b>oi</b> & "teste"</font>\n';
    const parsed = parse_message(msg, alice, room, { store, config });
    assert.equal(parsed.error, false);
    assert.equal(parsed.kind, 'chat');
    assert.equal(parsed.data, '&lt;b&gt;oi&lt;/b&gt; &amp; &quot;teste&quot;');
  });

  it('valida ciclo completo de desafio, aceitação, batalha, recado, fim de batalha e playing (Latin-1 e MacRoman)', () => {
    // Desafio Alice -> Bob
    const ch = parse_message('/system/desafio:Alice', alice, [bob], { store, config });
    assert.equal(ch.error, false);
    assert.equal(ch.command, 'desafio');
    store.create_challenge(alice.clientID, bob.clientID);

    // Aceitar sem desafio falha; com desafio funciona
    const fake_acc = parse_message(
      '<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">Carol</font> aceitou seu desafio. Clique <a href="asfunction:jogar,Carol"><u>aqui</u></a> para jogar.</font> \n',
      carol,
      [alice],
      { store, config }
    );
    assert.equal(fake_acc.error, true);

    const acc = parse_message(
      '<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">Bob</font> aceitou seu desafio. Clique <a href="asfunction:jogar,Bob"><u>aqui</u></a> para jogar.</font> \n',
      bob,
      [alice],
      { store, config }
    );
    assert.equal(acc.error, false);
    assert.equal(acc.kind, 'privmsg');
    assert.equal(acc.data, 'accepted');
    store.start_battle(alice.clientID, bob.clientID);

    // Carol desafia Bob enquanto Bob batalha com Alice -> playing em Latin-1 e MacRoman
    const playing_l1 = parse_message(
      '<font color="#33ff00">O jogador <font size="12" color="#ffffff">Bob</font> est\xe1 numa batalha com <font size="12" color="#ffffff">Alice</font> e n\xe3o pode aceitar seu desafio.</font> \n',
      bob,
      [carol],
      { store, config }
    );
    assert.equal(playing_l1.error, false);
    assert.equal(playing_l1.data, 'playing');
    assert.equal(playing_l1.is_mac_roman, false);

    const playing_mac = parse_message(
      '<font color="#33ff00">O jogador <font size="12" color="#ffffff">Bob</font> est\x87 numa batalha com <font size="12" color="#ffffff">Alice</font> e n\x8bo pode aceitar seu desafio.</font> \n',
      bob,
      [carol],
      { store, config }
    );
    assert.equal(playing_mac.error, false);
    assert.equal(playing_mac.data, 'playing');
    assert.equal(playing_mac.is_mac_roman, true);

    // sendchoices / sendmoves exigem XML válido e oponente real
    assert.equal(parse_message('/system/sendchoices:<choices><c id="1"/></choices>', alice, [bob], { store, config }).error, false);
    assert.equal(parse_message('/system/sendchoices:<broken', alice, [bob], { store, config }).error, true);
    assert.equal(parse_message('/system/sendchoices:<ok/>', alice, [carol], { store, config }).error, true);

    // recado válido com escape XSS (\n\n e <BR>, cores de todas as raças) vs cor inválida
    const rec = parse_message('/system/recado:<font color="#0065FF">Alice - <i>gg</i></font>\n\n', alice, [bob], { store, config });
    assert.equal(rec.error, false);
    assert.equal(rec.color, '#0065FF');
    assert.equal(rec.data, '&lt;i&gt;gg&lt;/i&gt;');
    const rec_br = parse_message('/system/recado:<font color="#00FF00">Alice - boa!</font><BR>', alice, [bob], { store, config });
    assert.equal(rec_br.error, false);
    assert.equal(rec_br.color, '#00FF00');
    assert.equal(rec_br.data, 'boa!');
    assert.equal(parse_message('/system/recado:<font color="#FF9900">Alice - ok</font><BR>', alice, [bob], { store, config }).error, false);
    assert.equal(parse_message('/system/recado:<font color="#123456">Alice - oi</font>\n\n', alice, [bob], { store, config }).error, true);

    // afinou só aceita parameters vazio
    assert.equal(parse_message('/system/afinou:', alice, [bob], { store, config }).error, false);
    assert.equal(parse_message('/system/afinou:extra', alice, [bob], { store, config }).error, true);

    // Broadcasts de fim de batalha (vitória e empate)
    const room = store.get_room_users('Thorvarium2');
    const won = parse_message(
      '<font color="#ffffff" size="12">Batalha encerrada: Alice derrotou Bob. A batalha durou 7 rounds.</font>\n',
      alice,
      room,
      { store, config }
    );
    assert.equal(won.error, false);
    assert.equal(won.data, 'battle_won');
    assert.equal(won.rounds, 7);

    const draw = parse_message(
      '<font color="#ffffff" size="12">Batalha encerrada: Alice e Bob empataram. A batalha durou 15 rounds.</font>\n',
      alice,
      room,
      { store, config }
    );
    assert.equal(draw.error, false);
    assert.equal(draw.data, 'battle_draw');
    assert.equal(draw.rounds, 15);
  });
});
