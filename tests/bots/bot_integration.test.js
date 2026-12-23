'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { create_server } = require('../../src/game-server/server.js');
const { load_config } = require('../../src/game-server/config.js');
const { BotAgent, STATE } = require('../../src/bots/bot_agent.js');
const { FfdkClient } = require('../../src/bots/ffdk_client.js');
const { build_choices_xml, build_moves_xml } = require('../../src/bots/game_data.js');
const { load_bots_config } = require('../../src/bots/config.js');

function wait_for_event(emitter, event, timeout_ms = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout aguardando evento "${event}"`));
    }, timeout_ms);
    emitter.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('bot: integração TCP com servidor real', () => {
  it('executa partida completa Bot vs Bot (dificil vs facil) sem nenhuma Exception do servidor', async () => {
    const config = load_config({ PORT: '0', HOST: '127.0.0.1' });
    const server = create_server(config);
    const addr = await server.start();

    const exceptions = [];
    const bot1 = new BotAgent({
      host: '127.0.0.1',
      port: addr.port,
      username: 'BotAlpha',
      difficulty: 'dificil',
      action_delay_ms: 5,
      turn_delay_ms: 5,
      chat_cooldown_ms: 5000,
      reconnect: false,
    });
    const bot2 = new BotAgent({
      host: '127.0.0.1',
      port: addr.port,
      username: 'BotBeta',
      difficulty: 'facil',
      action_delay_ms: 5,
      turn_delay_ms: 5,
      chat_cooldown_ms: 5000,
      reconnect: false,
    });

    bot1.on('protocol_exception', (e) => exceptions.push({ bot: 'bot1', e }));
    bot2.on('protocol_exception', (e) => exceptions.push({ bot: 'bot2', e }));

    try {
      const ready1 = wait_for_event(bot1, 'ready');
      const ready2 = wait_for_event(bot2, 'ready');
      bot1.start();
      bot2.start();
      await Promise.all([ready1, ready2]);

      const end1 = wait_for_event(bot1, 'battle_ended', 10000);
      const end2 = wait_for_event(bot2, 'battle_ended', 10000);

      assert.equal(bot1.challenge('BotBeta'), true);

      const [res1, res2] = await Promise.all([end1, end2]);
      assert.ok(res1.rounds >= 1);
      assert.equal(res1.rounds, res2.rounds);
      assert.equal(bot1.state, STATE.IDLE);
      assert.equal(bot2.state, STATE.IDLE);

      // Aguarda servidor processar broadcasts finais (Batalha encerrada + backtochat)
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(server.store.battles.size, 0);
      assert.equal(exceptions.length, 0, `Exceptions inesperadas: ${JSON.stringify(exceptions)}`);
    } finally {
      bot1.stop();
      bot2.stop();
      await server.stop();
    }
  });

  it('responde ocupado (playing) se desafiado durante batalha e trata desistência/desconexão', async () => {
    const config = load_config({ PORT: '0', HOST: '127.0.0.1' });
    const server = create_server(config);
    const addr = await server.start();

    const bot1 = new BotAgent({
      host: '127.0.0.1',
      port: addr.port,
      username: 'BotUm',
      difficulty: 'medio',
      action_delay_ms: 15,
      quiet: true,
      reconnect: false,
    });
    const bot2 = new BotAgent({
      host: '127.0.0.1',
      port: addr.port,
      username: 'BotDois',
      difficulty: 'medio',
      action_delay_ms: 15,
      quiet: true,
      reconnect: false,
    });
    const bot3 = new BotAgent({
      host: '127.0.0.1',
      port: addr.port,
      username: 'BotTres',
      difficulty: 'facil',
      action_delay_ms: 15,
      quiet: true,
      reconnect: false,
    });

    try {
      const r = Promise.all([
        wait_for_event(bot1, 'ready'),
        wait_for_event(bot2, 'ready'),
        wait_for_event(bot3, 'ready'),
      ]);
      bot1.start();
      bot2.start();
      bot3.start();
      await r;

      const started = wait_for_event(bot2, 'battle_started');
      bot1.challenge('BotDois');
      await started;

      // Bot3 tenta desafiar Bot2 enquanto Bot2 está em batalha com Bot1
      const playing_msg = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timeout esperando resposta playing')), 3000);
        bot3.client.on('room_action', ({ sender, message }) => {
          if (sender === 'BotDois' && message.includes('numa batalha com')) {
            clearTimeout(t);
            resolve(message);
          }
        });
      });
      bot3.challenge('BotDois');
      const msg = await playing_msg;
      assert.ok(msg.includes('BotUm'));

      // Desconexão abrupta de Bot1 libera Bot2 de volta para IDLE
      const aborted = wait_for_event(bot2, 'battle_aborted');
      bot1.stop();
      const abort_info = await aborted;
      assert.equal(abort_info.reason, 'opponent_exited');
      assert.equal(bot2.state, STATE.IDLE);

      // Chat na sala: Bot3 menciona Bot2 e recebe resposta
      bot2.quiet = false;
      bot2.chat_cooldown_ms = 0;
      const chat_reply = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timeout esperando resposta no chat')), 3000);
        bot3.client.on('room_action', ({ sender, message }) => {
          if (sender === 'BotDois' && message.includes('[BotDois]')) {
            clearTimeout(t);
            resolve(message);
          }
        });
      });
      bot3.client.send_chat('<font size="12" color="#ffffff">[BotTres]</font><font color="#cccccc"> oi BotDois</font>\n');
      const reply = await chat_reply;
      assert.ok(reply.includes('[BotDois]'));
    } finally {
      bot1.stop();
      bot2.stop();
      bot3.stop();
      await server.stop();
    }
  });

  it('reconecta automaticamente após reinício do servidor e carrega config padrão de bots', async () => {
    const bots_cfg = load_bots_config();
    assert.deepEqual(
      bots_cfg.bots.map((b) => ({ name: b.name, difficulty: b.difficulty })),
      [
        { name: '[BOT]Facil', difficulty: 'facil' },
        { name: '[BOT]Medio', difficulty: 'medio' },
        { name: '[BOT]Dificil', difficulty: 'dificil' },
      ]
    );

    const config1 = load_config({ PORT: '0', HOST: '127.0.0.1' });
    const server1 = create_server(config1);
    const addr = await server1.start();

    const bot = new BotAgent({
      host: '127.0.0.1',
      port: addr.port,
      username: 'ReconBot',
      difficulty: 'medio',
      reconnect: true,
      reconnect_base_ms: 40,
      reconnect_max_ms: 80,
      quiet: true,
    });

    let server2 = null;
    try {
      const ready1 = wait_for_event(bot, 'ready');
      bot.start();
      await ready1;

      const disc = wait_for_event(bot, 'disconnected');
      await server1.stop();
      await disc;

      const ready2 = wait_for_event(bot, 'ready', 5000);
      server2 = create_server(load_config({ PORT: String(addr.port), HOST: '127.0.0.1' }));
      await server2.start();
      await ready2;
      assert.equal(bot.state, STATE.IDLE);
    } finally {
      bot.stop();
      if (server2) await server2.stop();
    }
  });

  it('modo reativo (equipe=2): aguarda sendmoves do humano e continua respondendo após desync de HP', async () => {
    const config = load_config({ PORT: '0', HOST: '127.0.0.1' });
    const server = create_server(config);
    const addr = await server.start();

    const bot = new BotAgent({
      host: '127.0.0.1',
      port: addr.port,
      username: 'BotReativo',
      difficulty: 'medio',
      action_delay_ms: 15,
      end_grace_ms: 5000,
      quiet: true,
      reconnect: false,
    });
    const human = new FfdkClient({
      host: '127.0.0.1',
      port: addr.port,
      username: 'Humano',
      room_id: 'Thorvarium2',
      reconnect: false,
    });

    const bot_moves_received = [];
    const wait_bot_move = (expected_count) =>
      new Promise((resolve, reject) => {
        if (bot_moves_received.length >= expected_count) return resolve();
        const timer = setTimeout(() => reject(new Error(`Timeout aguardando sendmoves #${expected_count}`)), 3000);
        const on_action = ({ sender, message }) => {
          if (sender === 'BotReativo' && message.startsWith('/system/sendmoves:')) {
            if (bot_moves_received.length >= expected_count) {
              clearTimeout(timer);
              human.off('room_action', on_action);
              resolve();
            }
          }
        };
        human.on('room_action', on_action);
      });
    human.on('room_action', ({ sender, message }) => {
      if (sender === 'BotReativo' && message.startsWith('/system/sendmoves:')) {
        bot_moves_received.push(message);
      }
    });

    try {
      const bot_ready = wait_for_event(bot, 'ready');
      const human_ready = wait_for_event(human, 'ready');
      bot.start();
      human.connect();
      await Promise.all([bot_ready, human_ready]);

      // Humano desafia o bot (humano=equipe 1, bot=equipe 2)
      const accepted = new Promise((resolve) => {
        human.on('room_action', ({ sender, message }) => {
          if (sender === 'BotReativo' && message.includes('aceitou seu desafio.')) resolve();
        });
      });
      human.send_chat('/system/desafio:Humano', ['BotReativo']);
      await accepted;

      const battle_started = wait_for_event(bot, 'battle_started');
      human.send_chat('/system/gamestart:Humano', ['BotReativo']);
      const choices_xml = build_choices_xml({
        equipe: 1,
        raca: 1,
        scenario: { cenario: 0, asteroids: [], black_hole: null },
        ships: [
          { id: 1, modelo: 3, arma1: 2, arma2: 4 },
          { id: 2, modelo: 3, arma1: 1, arma2: 8 },
          { id: 3, modelo: 2, arma1: 3, arma2: 7 },
        ],
      });
      human.send_chat(`/system/sendchoices:${choices_xml}`, ['BotReativo']);
      await battle_started;

      // Mesmo esperando muito além de action_delay_ms, o bot NÃO deve enviar sendmoves antes do humano
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(bot_moves_received.length, 0);

      // Humano envia jogada do round 1 -> bot responde imediatamente
      const r1_resolved = wait_for_event(bot, 'turn_resolved');
      const r1_move = wait_bot_move(1);
      const moves_xml = build_moves_xml({
        player: 1,
        moves: [
          { ship_id: 1, x: 150, y: 120, rotation: 0, arma: 2, tx: 600, ty: 450 },
          { ship_id: 2, x: 120, y: 180, rotation: 0, arma: 1, tx: 600, ty: 450 },
          { ship_id: 3, x: 180, y: 150, rotation: 0, arma: 3, tx: 600, ty: 450 },
        ],
      });
      human.send_chat(`/system/sendmoves:${moves_xml}`, ['BotReativo']);
      await Promise.all([r1_resolved, r1_move]);
      assert.equal(bot_moves_received.length, 1);

      // Simula desync: BattleSim do bot acha que todas as naves do humano morreram no round 2
      for (const s of bot.sim.get_team_ships(1, false)) {
        s.hp = 1;
        s.alive = false;
      }
      const r2_resolved = wait_for_event(bot, 'turn_resolved');
      const r2_move = wait_bot_move(2);
      human.send_chat(`/system/sendmoves:${moves_xml}`, ['BotReativo']);
      await Promise.all([r2_resolved, r2_move]);
      assert.equal(bot_moves_received.length, 2);
      // Bot aguarda confirmação do humano em vez de abandonar a batalha imediatamente
      assert.equal(bot.state, STATE.IN_BATTLE);
      assert.ok(bot.sim_outcome !== null);

      // Humano ainda está vivo no Flash e envia round 3 -> bot continua respondendo!
      const r3_resolved = wait_for_event(bot, 'turn_resolved');
      const r3_move = wait_bot_move(3);
      human.send_chat(`/system/sendmoves:${moves_xml}`, ['BotReativo']);
      await Promise.all([r3_resolved, r3_move]);
      assert.equal(bot_moves_received.length, 3);
      assert.equal(bot.state, STATE.IN_BATTLE);

      // Quando o humano volta para a sala, o bot encerra e volta para IDLE imediatamente
      const bot_ended = wait_for_event(bot, 'battle_ended');
      human.send_chat('<font color="#ffffff" size="12">Humano voltou para a sala.</font>\n');
      await bot_ended;
      assert.equal(bot.state, STATE.IDLE);
    } finally {
      bot.stop();
      human.close();
      await server.stop();
    }
  });
});
