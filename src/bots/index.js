#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { DEFAULT_CONFIG_PATH, load_bots_config } = require('./config.js');
const { BotManager } = require('./manager.js');
const { create_logger } = require('../shared/logger.js');
const { create_storage } = require('../shared/storage/index.js');

function print_help() {
  console.log(`
Thorvarium 2 Bots — gerenciador orientado por arquivo de configuração

Uso:
  npm run bots -- [opções]

Opções:
  -c, --config <arquivo>   Arquivo JSON de configuração (padrão: config/bots.json)
  -H, --host <endereço>    Sobrescreve o host do servidor definido no JSON
  -p, --port <porta>       Sobrescreve a porta do servidor definida no JSON
  -h, --help               Mostra esta ajuda

Exemplos:
  npm run bots
  npm run bots -- --config config/bots.andrezitos.json
  npm run bots -- --host 192.168.0.10 --port 9000
`.trim());
}

function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        config: { type: 'string', short: 'c', default: process.env.BOTS_CONFIG || DEFAULT_CONFIG_PATH },
        host: { type: 'string', short: 'H' },
        port: { type: 'string', short: 'p' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    console.error(`Erro nos argumentos: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const { values } = parsed;
  if (values.help) {
    print_help();
    return;
  }

  let config;
  try {
    config = load_bots_config(values.config, {
      host: values.host || process.env.HOST,
      port: values.port !== undefined ? values.port : process.env.PORT,
    });
  } catch (err) {
    console.error(`Erro: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const storage = create_storage();
  const use_storage_log_sink = storage.config && storage.config.logs_storage !== 'none';

  const logger = create_logger({
    log_file: use_storage_log_sink ? '' : (process.env.LOG_FILE || ''),
    log_format: process.env.LOG_FORMAT || 'text',
    service: 'bots',
    sink: use_storage_log_sink ? storage.logs : null,
  });

  const manager = new BotManager(config, {
    logger: (line) => logger.info(line),
  });

  const summary = config.bots.map((b) => `${b.name}(${b.difficulty})`).join(', ');
  storage.init().then(() => {
    logger.info(`Iniciando ${config.bots.length} bot(s) em ${config.server.host}:${config.server.port}: ${summary}`);
    manager.start();
  }).catch((err) => {
    console.error(`Erro ao inicializar armazenamento: ${err.message}`);
    process.exit(1);
  });

  async function shutdown(signal) {
    logger.info(`Recebido ${signal}, desconectando bot(s)...`);
    manager.stop();
    logger.close();
    await storage.close().catch(() => {});
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main();
}

module.exports = { main };
