'use strict';

const { create_web_server } = require('./server.js');

const instance = create_web_server();

async function shutdown(signal) {
  console.log(`\nRecebido ${signal}, encerrando servidor web...`);
  await instance.stop();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

instance.start().catch((err) => {
  console.error('Falha ao iniciar servidor web:', err);
  process.exit(1);
});
