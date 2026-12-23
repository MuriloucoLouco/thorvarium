'use strict';

const { EventEmitter } = require('node:events');
const { BotAgent } = require('./bot_agent.js');

class BotManager extends EventEmitter {
  constructor(config, options = {}) {
    super();
    this.config = config;
    this.logger = options.logger || null;
    this.rng = options.rng || Math.random;
    this.agents_by_name = new Map();
    this.running = false;

    for (const spec of config.bots) {
      const agent = new BotAgent({
        host: config.server.host,
        port: config.server.port,
        room_id: config.server.room,
        username: spec.name,
        difficulty: spec.difficulty,
        quiet: spec.quiet,
        action_delay_ms: spec.action_delay_ms,
        turn_delay_ms: spec.turn_delay_ms,
        chat_cooldown_ms: spec.chat_cooldown_ms,
        chat_replies: spec.chat_replies,
        battle_openers: spec.battle_openers,
        battle_taunts: spec.battle_taunts,
        battle_kill_lines: spec.battle_kill_lines,
        reconnect: options.reconnect,
        end_grace_ms: options.end_grace_ms,
        wait_for_opponent_moves: options.wait_for_opponent_moves,
        rng: this.rng,
        logger: this.logger,
      });

      this.agents_by_name.set(spec.name, agent);
    }
  }

  get agents() {
    return Array.from(this.agents_by_name.values());
  }

  start() {
    if (this.running) return;
    this.running = true;
    for (const agent of this.agents_by_name.values()) {
      agent.start();
    }
  }

  stop() {
    this.running = false;
    for (const agent of this.agents_by_name.values()) {
      agent.stop();
    }
  }
}

module.exports = { BotManager };
