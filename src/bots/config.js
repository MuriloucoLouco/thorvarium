'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DIFFICULTIES } = require('./ai.js');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../../config/bots.json');

function to_positive_int(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function normalize_string_array(value) {
  if (!Array.isArray(value)) return undefined;
  const cleaned = value.filter((item) => typeof item === 'string' && item.trim().length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

function validate_bots_config(raw, overrides = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Configuração de bots inválida: esperado objeto JSON na raiz.');
  }

  const raw_server = raw.server && typeof raw.server === 'object' ? raw.server : {};
  const raw_defaults = raw.defaults && typeof raw.defaults === 'object' ? raw.defaults : {};

  const host = overrides.host || raw_server.host || '127.0.0.1';
  const port = overrides.port !== undefined
    ? Number.parseInt(String(overrides.port), 10)
    : Number.parseInt(String(raw_server.port ?? 9000), 10);
  const room = overrides.room || raw_server.room || 'Thorvarium2';

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Porta do servidor inválida na configuração de bots: "${port}".`);
  }

  if (!Array.isArray(raw.bots) || raw.bots.length === 0) {
    throw new Error('Configuração de bots inválida: o campo "bots" deve ser um array não vazio.');
  }

  const defaults = {
    action_delay_ms: to_positive_int(raw_defaults.actionDelayMs, 400),
    turn_delay_ms: to_positive_int(raw_defaults.turnDelayMs, 500),
    chat_cooldown_ms: to_positive_int(raw_defaults.chatCooldownMs, 3500),
    quiet: Boolean(raw_defaults.quiet),
  };

  const seen_names = new Set();
  const bots = [];

  for (let i = 0; i < raw.bots.length; i += 1) {
    const entry = raw.bots[i];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Entrada bots[${i}] inválida.`);
    }
    if (entry.enabled === false) continue;

    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) {
      throw new Error(`Entrada bots[${i}] precisa de um "name" válido.`);
    }
    const lower = name.toLowerCase();
    if (seen_names.has(lower)) {
      throw new Error(`Nome de bot duplicado na configuração: "${name}".`);
    }
    seen_names.add(lower);

    const difficulty = String(entry.difficulty || 'medio').toLowerCase();
    if (!DIFFICULTIES.includes(difficulty)) {
      throw new Error(`Dificuldade inválida "${entry.difficulty}" no bot "${name}". Use: ${DIFFICULTIES.join(', ')}.`);
    }

    bots.push({
      name,
      difficulty,
      quiet: entry.quiet !== undefined ? Boolean(entry.quiet) : defaults.quiet,
      action_delay_ms: to_positive_int(entry.actionDelayMs, defaults.action_delay_ms),
      turn_delay_ms: to_positive_int(entry.turnDelayMs, defaults.turn_delay_ms),
      chat_cooldown_ms: to_positive_int(entry.chatCooldownMs, defaults.chat_cooldown_ms),
      chat_replies: normalize_string_array(entry.chatReplies),
      battle_openers: normalize_string_array(entry.battleOpeners),
      battle_taunts: normalize_string_array(entry.battleTaunts),
      battle_kill_lines: normalize_string_array(entry.battleKillLines),
    });
  }

  if (bots.length === 0) {
    throw new Error('Nenhum bot habilitado encontrado na configuração.');
  }

  return Object.freeze({
    server: Object.freeze({ host, port, room }),
    defaults: Object.freeze(defaults),
    bots,
  });
}

function load_bots_config(config_path = DEFAULT_CONFIG_PATH, overrides = {}) {
  const resolved = path.resolve(config_path);
  let raw_text;
  try {
    raw_text = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Error(`Não foi possível ler o arquivo de configuração "${resolved}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw_text);
  } catch (err) {
    throw new Error(`JSON inválido em "${resolved}": ${err.message}`);
  }

  return validate_bots_config(parsed, overrides);
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  validate_bots_config,
  load_bots_config,
};
