'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { create_adapter: create_file_adapter } = require('../../shared/storage/adapters/file.js');

const SCHEMA_VERSION = 1;

function is_bot_username(username) {
  return typeof username === 'string' && username.toUpperCase().startsWith('[BOT]');
}

function create_battle_recorder({ enabled = false, dir = 'data/replays', storage = null, logger = null } = {}) {
  if (!enabled) {
    return {
      enabled: false,
      start_battle() {},
      record_choices() {},
      record_moves() {},
      record_violation() {},
      finish_battle() {},
    };
  }

  const resolved_dir = path.resolve(dir);
  const adapter = storage || create_file_adapter({ replays_dir: resolved_dir }, { logger }).replays;
  if (!storage) {
    fs.mkdirSync(resolved_dir, { recursive: true });
  }

  // battle_id -> objeto em construção até a batalha terminar
  const active = new Map();

  function start_battle(battle, p1_user, p2_user, room_id) {
    if (!battle || !p1_user || !p2_user) return;
    active.set(battle.id, {
      version: SCHEMA_VERSION,
      battle_id: battle.id,
      room_id: room_id || p1_user.roomID || '',
      started_at: new Date(battle.started_at || Date.now()).toISOString(),
      started_ms: battle.started_at || Date.now(),
      players: [
        { username: p1_user.username, is_bot: is_bot_username(p1_user.username) },
        { username: p2_user.username, is_bot: is_bot_username(p2_user.username) },
      ],
      choices: [],
      moves: [],
      violations: [],
    });
  }

  function record_choices(battle_id, sender_username, xml) {
    const rec = active.get(battle_id);
    if (!rec) return;
    rec.choices.push({
      ts: Date.now(),
      sender: sender_username,
      xml,
    });
  }

  function record_moves(battle_id, sender_username, xml) {
    const rec = active.get(battle_id);
    if (!rec) return;
    rec.moves.push({
      ts: Date.now(),
      sender: sender_username,
      xml,
    });
  }

  function record_violation(battle_id, { sender = '', command = '', code = '', reason = '', xml = '', snapshot = null } = {}) {
    const rec = active.get(battle_id);
    if (!rec) return;
    rec.violations.push({
      ts: Date.now(),
      sender,
      command,
      code,
      reason,
      xml,
      snapshot,
    });
  }

  function finish_battle(battle_id, { reason, winner = null, rounds = null } = {}) {
    const rec = active.get(battle_id);
    if (!rec) return;
    active.delete(battle_id);

    const now = Date.now();
    const resolved_rounds = Number.isInteger(rounds) && rounds >= 0
      ? rounds
      : Math.ceil(rec.moves.length / 2);
    const record = {
      version: rec.version,
      battle_id: rec.battle_id,
      room_id: rec.room_id,
      started_at: rec.started_at,
      ended_at: new Date(now).toISOString(),
      duration_ms: Math.max(0, now - rec.started_ms),
      players: rec.players,
      choices: rec.choices,
      moves: rec.moves,
      ...(rec.violations.length > 0 ? { violations: rec.violations } : {}),
      result: {
        reason: reason || 'unknown',
        winner,
        rounds: resolved_rounds,
      },
    };

    try {
      adapter.save(record);
    } catch (err) {
      if (logger) {
        logger.warn(`Falha ao gravar replay da batalha #${battle_id}: ${err.message}`);
      }
    }
  }

  return {
    enabled: true,
    dir: resolved_dir,
    start_battle,
    record_choices,
    record_moves,
    record_violation,
    finish_battle,
  };
}

module.exports = { create_battle_recorder };
