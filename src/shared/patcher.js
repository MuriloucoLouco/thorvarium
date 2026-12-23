#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { patch_swf } = require('./swf_patcher.js');

function run(argv = process.argv.slice(2)) {
  const [input, host, port_arg, output_arg] = argv;

  if (!input || !host || input === '-h' || input === '--help') {
    console.log('Uso: npm run patch -- <entrada.swf> <host> [porta] [saida.swf]');
    console.log('Ex.: npm run patch -- swf/original/thorvarium2.swf 127.0.0.1 9000');
    return input === '-h' || input === '--help' ? 0 : 1;
  }

  let port;
  let output = output_arg;

  // Permite omitir a porta e passar a saída direto como 3º argumento (ex: ... 127.0.0.1 out.swf)
  if (port_arg !== undefined) {
    if (/^\d+$/.test(port_arg)) {
      port = Number.parseInt(port_arg, 10);
    } else if (!output_arg) {
      output = port_arg;
    } else {
      console.error(`Porta inválida: "${port_arg}"`);
      return 1;
    }
  }

  if (!output) {
    const p = path.parse(input);
    const suffix = p.name.endsWith('_patched') ? '_custom' : '_patched';
    output = path.join(p.dir, `${p.name}${suffix}${p.ext || '.swf'}`);
  }

  try {
    const res = patch_swf(fs.readFileSync(input), { host, port });
    fs.writeFileSync(output, res.buffer);
    console.log(`Salvo em ${output} (${res.old_host}:${res.old_port} -> ${res.host}:${res.port})`);
    return 0;
  } catch (err) {
    console.error(`Erro: ${err.message}`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = run();
}

module.exports = { run };
