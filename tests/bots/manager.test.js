'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { create_server } = require('../../src/game-server/server.js');
const { validate_bots_config, load_bots_config } = require('../../src/bots/config.js');
const { BotManager } = require('../../src/bots/manager.js');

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

describe('bots: configuração declarativa e BotManager', () => {
  it('valida configuração de bots, rejeita inválidos e carrega preset andrezitos', () => {
    const cfg = validate_bots_config({
      server: { host: '127.0.0.1', port: 9000, room: 'Thorvarium2' },
      bots: [
        { name: 'Alpha', difficulty: 'dificil' },
        { name: 'Beta', difficulty: 'facil' },
        { name: 'Desligado', difficulty: 'medio', enabled: false },
      ],
    });
    assert.equal(cfg.bots.length, 2);

    assert.throws(() => validate_bots_config({ bots: [] }));
    assert.throws(() => validate_bots_config({
      bots: [
        { name: 'Dup', difficulty: 'facil' },
        { name: 'dup', difficulty: 'medio' },
      ],
    }));
    assert.throws(() => validate_bots_config({
      bots: [{ name: 'Bad', difficulty: 'impossivel' }],
    }));

    const andre_cfg = load_bots_config(path.resolve(__dirname, '../../config/bots.andrezitos.json'));
    assert.deepEqual(
      andre_cfg.bots.map((b) => b.name),
      ['[BOT]CosmeVidro', '[BOT]FrutigerAero', '[BOT]Andrezitos', '[BOT]Avestruz', '[BOT]VitoriaRegia']
    );
    for (const bot of andre_cfg.bots) {
      assert.ok(bot.chat_replies && bot.chat_replies.length >= 3);
      assert.ok(bot.battle_openers && bot.battle_openers.length >= 3);
      assert.ok(bot.battle_taunts && bot.battle_taunts.length >= 4);
      assert.ok(bot.battle_kill_lines && bot.battle_kill_lines.length >= 3);
    }
  });

  it('conecta todos os bots configurados na sala e aguarda desafios sem iniciar batalha sozinho', async () => {
    const server = create_server({ host: '127.0.0.1', port: 0, silent: true });
    const addr = await server.start();

    const cfg = validate_bots_config({
      server: { host: '127.0.0.1', port: addr.port, room: 'Thorvarium2' },
      defaults: { actionDelayMs: 15, turnDelayMs: 15, quiet: true },
      bots: [
        { name: '[BOT]GuardiaoA', difficulty: 'dificil' },
        { name: '[BOT]GuardiaoB', difficulty: 'facil' },
      ],
    });

    const manager = new BotManager(cfg, { reconnect: false });

    try {
      const ready_promises = manager.agents.map((a) => wait_for_event(a, 'ready'));
      manager.start();
      await Promise.all(ready_promises);

      assert.equal(server.store.get_room_users('Thorvarium2').length, 2);
      assert.equal(server.store.battles.size, 0);
      assert.equal(manager.agents.every((a) => a.is_idle()), true);
    } finally {
      manager.stop();
      await server.stop();
    }
  });
});
