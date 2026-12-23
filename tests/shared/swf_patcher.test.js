'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { patch_swf } = require('../../src/shared/swf_patcher.js');
const { run: run_cli } = require('../../src/shared/patcher.js');

const ORIGINAL_DIR = path.resolve(__dirname, '..', '..', 'swf', 'original');
const PATCHED_DIR = path.resolve(__dirname, '..', '..', 'swf', 'patched');

const FILES = ['thorvarium1.2.swf', 'thorvarium1.3.swf', 'thorvarium2.swf'];

describe('swf_patcher', () => {
  it('patcheia 1.2, 1.3 e 2 originais (HOST curto/longo, PORT, UseNetwork e fix do Ruffle)', () => {
    for (const name of FILES) {
      const orig = fs.readFileSync(path.join(ORIGINAL_DIR, name));

      const short_res = patch_swf(orig, { host: '127.0.0.1', port: 9000 });
      assert.equal(short_res.old_host, 'tf.globo.com');
      assert.equal(short_res.host, '127.0.0.1');
      assert.equal(short_res.ruffle_fixed, true);
      assert.equal(short_res.buffer.readUInt32LE(4), short_res.buffer.length);

      // Re-patcheia o resultado com domínio maior e outra porta (fix do Ruffle é idempotente)
      const long_host = 'play.thorvarium-custom-server.example.com.br';
      const long_res = patch_swf(short_res.buffer, { host: long_host, port: 12345 });
      assert.equal(long_res.old_host, '127.0.0.1');
      assert.equal(long_res.old_port, 9000);
      assert.equal(long_res.host, long_host);
      assert.equal(long_res.port, 12345);
      assert.equal(long_res.ruffle_fixed, false);
      assert.equal(long_res.buffer.readUInt32LE(4), long_res.buffer.length);
    }
  });

  it('corrige MacRoman -> Latin-1, barra invertida nos nomes e <BR> no chat do thorvarium2', () => {
    const orig = fs.readFileSync(path.join(ORIGINAL_DIR, 'thorvarium2.swf'));
    const { buffer } = patch_swf(orig, { host: '127.0.0.1', port: 9000 });
    const text = buffer.toString('latin1');

    assert.equal(text.includes('Voc\x90'), false);
    assert.equal(text.includes('N\xccO'), false);
    assert.equal(text.includes('Voc\xea foi desafiado'), true);
    assert.equal(text.includes('N\xc3O</u></a> para recusar.</font><BR>'), true);
    assert.equal(text.includes('\0">\\\0'), false);
    assert.equal(text.includes(' entrou na sala.</font><BR>'), true);
    assert.equal(text.includes('</font>\n\n'), false);
    assert.equal(text.includes('</font><BR>\0adversario\0/system/recado:'), true);
  });

  it('swf/patched corresponde exatamente à saída do patcher para 127.0.0.1:9000', () => {
    for (const name of FILES) {
      const orig = fs.readFileSync(path.join(ORIGINAL_DIR, name));
      const patched = fs.readFileSync(path.join(PATCHED_DIR, name));
      const expected = patch_swf(orig, { host: '127.0.0.1', port: 9000 }).buffer;
      assert.equal(patched.equals(expected), true);
    }
  });

  it('suporta SWF comprimido (CWS)', () => {
    const fws = fs.readFileSync(path.join(ORIGINAL_DIR, 'thorvarium2.swf'));
    const cws_hdr = Buffer.from(fws.subarray(0, 8));
    cws_hdr.write('CWS', 0, 3, 'ascii');
    const cws = Buffer.concat([cws_hdr, zlib.deflateSync(fws.subarray(8))]);

    const res = patch_swf(cws, { host: '10.0.0.5', port: 9999 });
    assert.equal(res.buffer.subarray(0, 3).toString('ascii'), 'CWS');
    assert.equal(res.ruffle_fixed, true);

    const again = patch_swf(res.buffer, { host: '127.0.0.1' });
    assert.equal(again.old_host, '10.0.0.5');
    assert.equal(again.old_port, 9999);
    assert.equal(again.ruffle_fixed, false);
  });

  it('rejeita host ou porta inválidos', () => {
    const orig = fs.readFileSync(path.join(ORIGINAL_DIR, 'thorvarium2.swf'));
    assert.throws(() => patch_swf(orig, { host: '' }));
    assert.throws(() => patch_swf(orig, { host: '127.0.0.1', port: 70000 }));
    assert.throws(() => patch_swf(Buffer.from('invalido'), { host: '127.0.0.1' }));
  });

  it('executa a CLI simples <entrada> <host> [porta] [saida]', () => {
    const tmp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-patch-'));
    const out = path.join(tmp_dir, 'out.swf');
    try {
      assert.equal(run_cli([path.join(ORIGINAL_DIR, 'thorvarium2.swf'), '127.0.0.1', '9050', out]), 0);
      const check = patch_swf(fs.readFileSync(out), { host: 'localhost' });
      assert.equal(check.old_host, '127.0.0.1');
      assert.equal(check.old_port, 9050);
      assert.equal(check.ruffle_fixed, false);
    } finally {
      fs.rmSync(tmp_dir, { recursive: true, force: true });
    }
  });
});
