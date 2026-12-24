#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { create_server } = require('./game-server/server.js');
const { create_web_server } = require('./web/server.js');
const { DEFAULT_CONFIG_PATH, load_bots_config } = require('./bots/config.js');
const { BotManager } = require('./bots/manager.js');
const { create_logger } = require('./shared/logger.js');
const { create_storage } = require('./shared/storage/index.js');

function parse_bool(value, fallback = true) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

function create_all_in_one(options = {}) {
  const bots_enabled = options.bots_enabled !== undefined
    ? Boolean(options.bots_enabled)
    : parse_bool(process.env.BOTS_ENABLED, true);
  const bots_config_path = options.bots_config_path || process.env.BOTS_CONFIG || DEFAULT_CONFIG_PATH;
  const silent = Boolean(options.silent);

  const storage = options.storage || create_storage(options.storage_config || {});
  const use_storage_log_sink = storage.config && storage.config.logs_storage !== 'none';
  const game_overrides = { silent, storage, ...(options.game || {}) };
  const game = create_server(game_overrides);

  let web = null;
  let bots = null;
  let bot_logger = null;

  async function start() {
    const game_addr = await game.start();
    // Quando escuta em todas as interfaces (0.0.0.0/::), os serviços locais conectam via loopback.
    let local_game_host = game_addr.address;
    if (local_game_host === '0.0.0.0' || local_game_host === '::') {
      local_game_host = '127.0.0.1';
    }

    web = create_web_server({
      silent,
      game_host: local_game_host,
      game_port: game_addr.port,
      log_sink: use_storage_log_sink ? storage.logs : null,
      ...(options.web || {}),
    });
    const web_addr = await web.start();

    if (bots_enabled) {
      bot_logger = create_logger({
        silent,
        log_file: use_storage_log_sink ? '' : (process.env.LOG_FILE || ''),
        log_format: process.env.LOG_FORMAT || 'text',
        service: 'bots',
        sink: use_storage_log_sink ? storage.logs : null,
      });

      const bots_cfg = options.bots_config
        ? {
            ...options.bots_config,
            server: {
              ...options.bots_config.server,
              host: local_game_host,
              port: game_addr.port,
            },
          }
        : load_bots_config(bots_config_path, {
            host: local_game_host,
            port: game_addr.port,
          });

      bots = new BotManager(bots_cfg, {
        logger: (line) => bot_logger.info(line),
        ...(options.bot_options || {}),
      });

      const bot_names = bots_cfg.bots.map((b) => `${b.name}(${b.difficulty})`);
      const summary = bot_names.join(', ');
      const start_msg = `Iniciando ${bots_cfg.bots.length} bot(s) em `
        + `${local_game_host}:${game_addr.port}: ${summary}`;
      bot_logger.info(start_msg);
      bots.start();
    }

    return { game_addr, web_addr };
  }

  async function stop() {
    if (bots) {
      bots.stop();
      bots = null;
    }
    if (bot_logger) {
      bot_logger.close();
      bot_logger = null;
    }
    if (web) {
      await web.stop();
      web = null;
    }
    await game.stop();
    if (!options.storage) {
      await storage.close();
    }
  }

  return {
    game,
    get web() { return web; },
    get bots() { return bots; },
    start,
    stop,
  };
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      config: { type: 'string', short: 'c' },
      'no-bots': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    console.log(`
Thorvarium 2 — modo processo único (game-server + web + bots)

Uso:
  npm run all -- [opções]

Opções:
  -c, --config <arquivo>   Arquivo JSON dos bots (padrão: config/bots.json ou BOTS_CONFIG)
      --no-bots            Sobe apenas game-server e web
  -h, --help               Mostra esta ajuda

Variáveis úteis:
  PORT=9000 WEB_PORT=8080 BOTS_ENABLED=1 BOTS_CONFIG=config/bots.json
`.trim());
    return;
  }

  const instance = create_all_in_one({
    bots_enabled: values['no-bots'] ? false : undefined,
    bots_config_path: values.config,
  });

  let shutting_down = false;
  async function shutdown(signal) {
    if (shutting_down) {
      return;
    }
    shutting_down = true;
    console.log(`\nRecebido ${signal}, encerrando todos os serviços...`);
    await instance.stop();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  instance.start().catch((err) => {
    console.error('Falha ao iniciar modo unificado:', err);
    process.exit(1);
  });
}

if (require.main === module) {
  main();
}

module.exports = { create_all_in_one, main };
