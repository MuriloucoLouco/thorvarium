'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { decode_hex, encode_text, secure_text, filter } = require('../../src/shared/tools.js');
const { create_socket_framer } = require('../../src/shared/protocol/framing.js');

describe('tools: hex encoding/decoding', () => {
  it('faz round-trip de ASCII, Latin-1 e bytes MacRoman', () => {
    const samples = [
      'Thorvarium2',
      'João_123.br',
      'est\xe1 numa batalha e n\xe3o pode',
      'est\x87 numa batalha e n\x8bo pode',
    ];
    for (const sample of samples) {
      const encoded = encode_text(sample);
      assert.equal(typeof encoded, 'string');
      assert.equal(decode_hex(encoded), sample);
    }
  });

  it('rejeita hex inválido, tamanho ímpar ou entradas vazias', () => {
    assert.equal(decode_hex(''), null);
    assert.equal(decode_hex('ABC'), null);
    assert.equal(decode_hex('ZZZZ'), null);
    assert.equal(decode_hex(null), null);
    assert.equal(encode_text(''), null);
    assert.equal(encode_text(undefined), null);
  });

  it('não vaza variável global letter no encode_text', () => {
    delete global.letter;
    encode_text('abc');
    assert.equal('letter' in global, false);
  });
});

describe('tools: secure_text & filter', () => {
  it('escapa caracteres HTML perigosos contra XSS', () => {
    const raw = `<a href="asfunction:jogar,'x'">&<b>oi</b></a>`;
    assert.equal(
      secure_text(raw),
      '&lt;a href=&quot;asfunction:jogar,&#039;x&#039;&quot;&gt;&amp;&lt;b&gt;oi&lt;/b&gt;&lt;/a&gt;'
    );
  });

  it('filtra destinatários corretamente e trata RecipientList ausente/malformado', () => {
    const room_users = [
      { clientID: 1, username: 'Alice' },
      { clientID: 2, username: 'Bob' },
      { clientID: 3, username: 'Carol' },
    ];

    assert.equal(filter(room_users, undefined).length, 3);
    assert.deepEqual(
      filter(room_users, [{ $: { user0: encode_text('Bob') } }]).map((u) => u.username),
      ['Bob']
    );
    assert.deepEqual(filter(room_users, [{}]), []);
    assert.deepEqual(filter(room_users, []), []);
  });
});

describe('framing: create_socket_framer', () => {
  it('remonta mensagens fragmentadas e separa mensagens concatenadas por \\0', () => {
    const received = [];
    const framer = create_socket_framer({
      max_packet_bytes: 1024,
      on_message: (m) => received.push(m),
    });

    framer.push(Buffer.from('<Sys', 'latin1'));
    framer.push(Buffer.from('tem.Heartbeat/>\0<Room.', 'latin1'));
    framer.push(Buffer.from('Exit/>\0\0<Ok/>\0', 'latin1'));

    assert.deepEqual(received, ['<System.Heartbeat/>', '<Room.Exit/>', '<Ok/>']);
  });

  it('dispara on_overflow quando pacote ultrapassa max_packet_bytes', () => {
    let overflowed = 0;
    const framer = create_socket_framer({
      max_packet_bytes: 16,
      on_message: () => {},
      on_overflow: (sz) => {
        overflowed = sz;
      },
    });

    framer.push(Buffer.from('A'.repeat(20), 'latin1'));
    assert.equal(overflowed, 20);
  });
});
