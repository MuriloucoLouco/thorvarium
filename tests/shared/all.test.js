'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { create_all_in_one } = require('../../src/all.js');
const { validate_bots_config } = require('../../src/bots/config.js');

function http_get(port, req_path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: req_path }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
  });
}

function wait_for_event(emitter, event_name, timeout_ms = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(event_name, on_ev);
      reject(new Error(`Timeout aguardando evento "${event_name}"`));
    }, timeout_ms);
    function on_ev(payload) {
      clearTimeout(timer);
      resolve(payload);
    }
    emitter.once(event_name, on_ev);
  });
}

describe('all-in-one: game-server + web + bots no mesmo processo', () => {
  it('sobe os 3 serviços juntos, responde /health e conecta os bots na sala', async () => {
    const bots_config = validate_bots_config({
      server: { host: '127.0.0.1', port: 9000, room: 'Thorvarium2' },
      bots: [{ name: '[BOT]Unico', difficulty: 'medio' }],
    });

    const app = create_all_in_one({
      silent: true,
      game: { host: '127.0.0.1', port: 0, accounts_file: '', motd_enabled: false },
      web: { host: '127.0.0.1', port: 0 },
      bots_enabled: true,
      bots_config,
      bot_options: { reconnect: false },
    });

    try {
      const { web_addr } = await app.start();
      const health = await http_get(web_addr.port, '/health');
      assert.equal(health.status, 200);
      assert.equal(JSON.parse(health.body).ok, true);

      const bot = app.bots.agents_by_name.get('[BOT]Unico');
      if (app.game.store.get_room_users('Thorvarium2').length === 0) {
        await wait_for_event(bot, 'ready');
      }
      assert.equal(app.game.store.get_room_users('Thorvarium2').length, 1);
    } finally {
      await app.stop();
    }
  });
});
