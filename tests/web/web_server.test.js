'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { create_server } = require('../../src/game-server/server.js');
const { create_web_server } = require('../../src/web/server.js');
const { encode_text } = require('../../src/shared/tools.js');

function http_get(port, req_path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: req_path }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
  });
}

function build_masked_client_frame(payload_buf, opcode = 0x02) {
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(payload_buf.length);
  for (let i = 0; i < payload_buf.length; i += 1) {
    masked[i] = payload_buf[i] ^ mask[i & 3];
  }
  let hdr;
  if (payload_buf.length < 126) {
    hdr = Buffer.from([0x80 | opcode, 0x80 | payload_buf.length]);
  } else {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(payload_buf.length, 2);
  }
  return Buffer.concat([hdr, mask, masked]);
}

function decode_first_server_frame(buf) {
  if (buf.length < 2) return null;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  }
  if (buf.length < offset + len) return null;
  return buf.subarray(offset, offset + len);
}

describe('web: servidor HTTP simples + proxy WebSocket para Ruffle', () => {
  it('serve index.html, thorvarium2.swf, /health e bloqueia path traversal', async () => {
    const web = create_web_server({ host: '127.0.0.1', port: 0, silent: true });
    const addr = await web.start();
    try {
      const index = await http_get(addr.port, '/');
      assert.equal(index.status, 200);
      assert.match(index.headers['content-type'], /text\/html/);
      assert.equal(index.headers['x-content-type-options'], 'nosniff');
      assert.equal(index.headers['x-frame-options'], 'DENY');
      assert.equal(index.headers['referrer-policy'], 'no-referrer');
      assert.match(index.headers['content-security-policy'], /script-src[^;]*https:\/\/unpkg\.com/);
      assert.match(index.headers['content-security-policy'], /connect-src[^;]*https:\/\/unpkg\.com/);
      assert.match(index.body.toString('utf8'), /thorvarium2\.swf/);
      assert.match(index.body.toString('utf8'), /\/ruffle\/ruffle\.js/);
      assert.match(index.body.toString('utf8'), /socketProxy/);

      const ruffle_js = await http_get(addr.port, '/ruffle/ruffle.js');
      assert.equal(ruffle_js.status, 200);
      assert.match(ruffle_js.headers['content-type'], /application\/javascript/);
      assert.ok(ruffle_js.body.length > 10000);

      const swf = await http_get(addr.port, '/swf/thorvarium2.swf');
      assert.equal(swf.status, 200);
      assert.equal(swf.headers['content-type'], 'application/x-shockwave-flash');
      assert.equal(swf.body.subarray(0, 3).toString('ascii'), 'FWS');

      const health = await http_get(addr.port, '/health');
      assert.equal(health.status, 200);
      assert.equal(health.headers['x-content-type-options'], 'nosniff');
      assert.equal(health.headers['x-frame-options'], 'DENY');
      assert.equal(health.headers['referrer-policy'], 'no-referrer');
      assert.ok(health.headers['content-security-policy']);
      assert.equal(JSON.parse(health.body.toString('utf8')).ok, true);

      const trav = await http_get(addr.port, '/swf/../../package.json');
      assert.equal(trav.status, 400);
    } finally {
      await web.stop();
    }
  });

  it('faz ponte WebSocket (/ws) <-> TCP do game-server e realiza login FFDK', async () => {
    const game = create_server({ host: '127.0.0.1', port: 0, silent: true });
    const game_addr = await game.start();
    const web = create_web_server({
      host: '127.0.0.1',
      port: 0,
      game_host: '127.0.0.1',
      game_port: game_addr.port,
      silent: true,
    });
    const web_addr = await web.start();

    let sock = null;
    try {
      const key = crypto.randomBytes(16).toString('base64');
      const response_text = await new Promise((resolve, reject) => {
        sock = net.createConnection({ host: '127.0.0.1', port: web_addr.port });
        let upgraded = false;
        let buf = Buffer.alloc(0);

        sock.on('connect', () => {
          sock.write(
            'GET /ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${web_addr.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
          );
        });

        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (!upgraded) {
            const hdr_end = buf.indexOf('\r\n\r\n');
            if (hdr_end === -1) return;
            const hdr = buf.subarray(0, hdr_end).toString('utf8');
            assert.match(hdr, /^HTTP\/1\.1 101 Switching Protocols/);
            upgraded = true;
            buf = buf.subarray(hdr_end + 4);

            const login = `<System.Login msgID="1"><Username>${encode_text('WebPlayer')}</Username></System.Login>\0`;
            sock.write(build_masked_client_frame(Buffer.from(login, 'latin1')));
          }

          const payload = decode_first_server_frame(buf);
          if (payload) {
            resolve(payload.toString('latin1'));
          }
        });

        sock.on('error', reject);
      });

      assert.match(response_text, /<Accepted msgID="1"><Ticket>\d+<\/Ticket><\/Accepted>/);
      assert.ok(game.store.get_user_by_username('WebPlayer'));
    } finally {
      if (sock) sock.destroy();
      await web.stop();
      await game.stop();
    }
  });

  it('bloqueia Origin não autorizada no /ws', async () => {
    const web = create_web_server({ host: '127.0.0.1', port: 0, silent: true });
    const addr = await web.start();
    try {
      const status_line = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: addr.port });
        sock.on('connect', () => {
          sock.write(
            'GET /ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${addr.port}\r\n` +
            'Origin: https://evil.example.com\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
          );
        });
        sock.on('data', (chunk) => {
          resolve(chunk.toString('utf8').split('\r\n')[0]);
          sock.destroy();
        });
        sock.on('error', reject);
      });
      assert.equal(status_line, 'HTTP/1.1 403 Forbidden');
    } finally {
      await web.stop();
    }
  });

  it('valida esquema (http vs https) no Origin do /ws respeitando trust_proxy', async () => {
    const game = create_server({ host: '127.0.0.1', port: 0, silent: true });
    const game_addr = await game.start();
    const web_direct = create_web_server({
      host: '127.0.0.1',
      port: 0,
      game_host: '127.0.0.1',
      game_port: game_addr.port,
      trust_proxy: false,
      silent: true,
    });
    const web_proxy = create_web_server({
      host: '127.0.0.1',
      port: 0,
      game_host: '127.0.0.1',
      game_port: game_addr.port,
      trust_proxy: true,
      silent: true,
    });
    const direct_addr = await web_direct.start();
    const proxy_addr = await web_proxy.start();

    const try_upgrade = (port, headers_extra) => new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      sock.on('connect', () => {
        sock.write(
          'GET /ws HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${port}\r\n` +
          headers_extra +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n'
        );
      });
      sock.on('data', (chunk) => {
        resolve(chunk.toString('utf8').split('\r\n')[0]);
        sock.destroy();
      });
      sock.on('error', reject);
    });

    try {
      // HTTP direto rejeita Origin https://
      assert.equal(
        await try_upgrade(direct_addr.port, `Origin: https://127.0.0.1:${direct_addr.port}\r\n`),
        'HTTP/1.1 403 Forbidden'
      );
      // HTTP direto aceita Origin http://
      assert.equal(
        await try_upgrade(direct_addr.port, `Origin: http://127.0.0.1:${direct_addr.port}\r\n`),
        'HTTP/1.1 101 Switching Protocols'
      );
      // trust_proxy + X-Forwarded-Proto: https rejeita Origin http://
      assert.equal(
        await try_upgrade(proxy_addr.port, `Origin: http://127.0.0.1:${proxy_addr.port}\r\nX-Forwarded-Proto: https\r\n`),
        'HTTP/1.1 403 Forbidden'
      );
      // trust_proxy + X-Forwarded-Proto: https aceita Origin https://
      assert.equal(
        await try_upgrade(proxy_addr.port, `Origin: https://127.0.0.1:${proxy_addr.port}\r\nX-Forwarded-Proto: https\r\n`),
        'HTTP/1.1 101 Switching Protocols'
      );
    } finally {
      await web_direct.stop();
      await web_proxy.stop();
      await game.stop();
    }
  });

  it('bloqueia IP banido no /ws', async () => {
    const web = create_web_server({
      host: '127.0.0.1',
      port: 0,
      banned_ips: ['127.0.0.1'],
      silent: true,
    });
    const addr = await web.start();
    try {
      const status_line = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: addr.port });
        sock.on('connect', () => {
          sock.write(
            'GET /ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${addr.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
          );
        });
        sock.on('data', (chunk) => {
          resolve(chunk.toString('utf8').split('\r\n')[0]);
          sock.destroy();
        });
        sock.on('error', reject);
      });
      assert.equal(status_line, 'HTTP/1.1 403 Forbidden');
    } finally {
      await web.stop();
    }
  });

  it('usa o último IP de X-Forwarded-For quando trust_proxy=true (evita spoof de IP banido)', async () => {
    const web = create_web_server({
      host: '127.0.0.1',
      port: 0,
      trust_proxy: true,
      banned_ips: ['203.0.113.9'],
      silent: true,
    });
    const addr = await web.start();
    try {
      const status_line = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: addr.port });
        sock.on('connect', () => {
          sock.write(
            'GET /ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${addr.port}\r\n` +
            'X-Forwarded-For: 1.2.3.4, 203.0.113.9\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
          );
        });
        sock.on('data', (chunk) => {
          resolve(chunk.toString('utf8').split('\r\n')[0]);
          sock.destroy();
        });
        sock.on('error', reject);
      });
      assert.equal(status_line, 'HTTP/1.1 403 Forbidden');
    } finally {
      await web.stop();
    }
  });

  it('converte WS Pong do navegador em <System.Heartbeat/> no game-server (evita timeout em aba em segundo plano)', async () => {
    const game = create_server({
      host: '127.0.0.1',
      port: 0,
      heartbeat_interval_ms: 60000,
      heartbeat_timeout_ms: 150,
      silent: true,
    });
    const game_addr = await game.start();
    const web = create_web_server({
      host: '127.0.0.1',
      port: 0,
      game_host: '127.0.0.1',
      game_port: game_addr.port,
      silent: true,
    });
    const web_addr = await web.start();

    let sock = null;
    try {
      const key = crypto.randomBytes(16).toString('base64');
      await new Promise((resolve, reject) => {
        sock = net.createConnection({ host: '127.0.0.1', port: web_addr.port });
        let upgraded = false;
        let buf = Buffer.alloc(0);

        sock.on('connect', () => {
          sock.write(
            'GET /ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${web_addr.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
          );
        });

        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (!upgraded) {
            const hdr_end = buf.indexOf('\r\n\r\n');
            if (hdr_end === -1) return;
            upgraded = true;
            buf = buf.subarray(hdr_end + 4);
            const login = `<System.Login msgID="1"><Username>${encode_text('BgPlayer')}</Username></System.Login>\0`;
            sock.write(build_masked_client_frame(Buffer.from(login, 'latin1')));
          }
          const payload = decode_first_server_frame(buf);
          if (payload && payload.toString('latin1').includes('<Accepted')) {
            resolve();
          }
        });

        sock.on('error', reject);
      });

      assert.ok(game.store.get_user_by_username('BgPlayer'));

      // Aguarda 100ms e envia WS Pong (opcode 0x0a) simulando aba em segundo plano
      await new Promise((r) => setTimeout(r, 100));
      sock.write(build_masked_client_frame(Buffer.alloc(0), 0x0a));
      await new Promise((r) => setTimeout(r, 80));

      // 180ms após o login (> 150ms), mas apenas ~80ms após o Pong: deve continuar conectado
      game.run_heartbeat_tick(Date.now());
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(game.store.get_user_by_username('BgPlayer'));

      // Sem novos Pongs e com tempo avançado além do timeout: desconecta normalmente
      game.run_heartbeat_tick(Date.now() + 500);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(game.store.get_user_by_username('BgPlayer'), null);
    } finally {
      if (sock) sock.destroy();
      await web.stop();
      await game.stop();
    }
  });

  it('limpa usuário imediatamente no game-server quando o cliente WS encerra TCP sem frame Close (half-open)', async () => {
    const game = create_server({ host: '127.0.0.1', port: 0, silent: true });
    const game_addr = await game.start();
    const web = create_web_server({
      host: '127.0.0.1',
      port: 0,
      game_host: '127.0.0.1',
      game_port: game_addr.port,
      silent: true,
    });
    const web_addr = await web.start();

    let sock = null;
    try {
      const key = crypto.randomBytes(16).toString('base64');
      await new Promise((resolve, reject) => {
        sock = net.createConnection({ host: '127.0.0.1', port: web_addr.port });
        let upgraded = false;
        let buf = Buffer.alloc(0);

        sock.on('connect', () => {
          sock.write(
            'GET /ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${web_addr.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
          );
        });

        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (!upgraded) {
            const hdr_end = buf.indexOf('\r\n\r\n');
            if (hdr_end === -1) return;
            upgraded = true;
            buf = buf.subarray(hdr_end + 4);
            const login = `<System.Login msgID="1"><Username>${encode_text('AbruptUser')}</Username></System.Login>\0`;
            sock.write(build_masked_client_frame(Buffer.from(login, 'latin1')));
          }
          const payload = decode_first_server_frame(buf);
          if (payload && payload.toString('latin1').includes('<Accepted')) {
            resolve();
          }
        });

        sock.on('error', reject);
      });

      assert.ok(game.store.get_user_by_username('AbruptUser'));
      sock.destroy();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(game.store.get_user_by_username('AbruptUser'), null);
    } finally {
      if (sock) sock.destroy();
      await web.stop();
      await game.stop();
    }
  });
});
