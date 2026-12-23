'use strict';

const { create_server } = require('./server.js');

const instance = create_server();

async function shutdown(signal) {
  console.log(`\nRecebido ${signal}, encerrando servidor com segurança...`);
  await instance.stop();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

instance.start().catch((err) => {
  console.error('Falha ao iniciar servidor:', err);
  process.exit(1);
});
