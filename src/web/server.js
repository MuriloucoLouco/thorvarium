'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { load_web_config } = require('./config.js');
const { create_logger } = require('../shared/logger.js');
const { create_ws_proxy } = require('./ws_proxy.js');

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://unpkg.com; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss: https://unpkg.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'",
});

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.swf': 'application/x-shockwave-flash',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

function resolve_safe_path(root_dir, req_subpath) {
  const clean = decodeURIComponent(req_subpath).replace(/^\/+/, '');
  const full = path.resolve(root_dir, clean);
  const root = path.resolve(root_dir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    return null;
  }
  return full;
}

function serve_file(res, file_path) {
  fs.stat(file_path, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(file_path).toLowerCase();
    const content_type = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': content_type,
      'Content-Length': stat.size,
      'Cache-Control': ext === '.wasm' ? 'public, max-age=86400' : 'no-cache',
    });

    const stream = fs.createReadStream(file_path);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end();
    });
    stream.pipe(res);
  });
}

function create_web_server(overrides = {}) {
  const config = Object.freeze({ ...load_web_config(), ...overrides });
  const logger = overrides.logger || create_logger({
    debug_mode: config.debug_mode,
    silent: Boolean(overrides.silent),
    log_file: config.log_file,
    log_format: config.log_format,
    service: 'web',
    sink: overrides.log_sink || null,
  });

  const public_dir = overrides.public_dir || path.resolve(__dirname, '../../public');
  const swf_dir = overrides.swf_dir || path.resolve(__dirname, '../../swf/patched');
  const ruffle_dir = overrides.ruffle_dir || path.dirname(require.resolve('@ruffle-rs/ruffle/package.json'));
  const started_at = Date.now();

  const ws_proxy = create_ws_proxy({
    game_host: config.game_host,
    game_port: config.game_port,
    max_connections_per_ip: config.ws_max_connections_per_ip,
    max_frame_bytes: config.ws_max_frame_bytes,
    trust_proxy: config.trust_proxy,
    allowed_origins: config.allowed_origins,
    banned_ips: config.banned_ips,
    logger,
  });

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const pathname = (req.url || '/').split('?')[0];

    if (pathname === '/health') {
      const body = JSON.stringify({
        ok: true,
        uptime_s: Math.floor((Date.now() - started_at) / 1000),
      });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    if (pathname.startsWith('/ruffle/')) {
      let target = null;
      try {
        target = resolve_safe_path(ruffle_dir, pathname.slice('/ruffle/'.length));
      } catch (_) {
        target = null;
      }
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      serve_file(res, target);
      return;
    }

    if (pathname.startsWith('/swf/')) {
      let target = null;
      try {
        target = resolve_safe_path(swf_dir, pathname.slice('/swf/'.length));
      } catch (_) {
        target = null;
      }
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      serve_file(res, target);
      return;
    }

    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    let target = null;
    try {
      target = resolve_safe_path(public_dir, rel);
    } catch (_) {
      target = null;
    }
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    serve_file(res, target);
  });

  server.on('upgrade', (req, socket, head) => {
    ws_proxy.handle_upgrade(req, socket, head);
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        logger.info(
          `Servidor Web Thorvarium rodando em http://${addr.address}:${addr.port} (proxy WS -> ${config.game_host}:${config.game_port})`
        );
        resolve(addr);
      });
    });
  }

  function stop() {
    return new Promise((resolve) => {
      ws_proxy.close_all();
      if (!server.listening) {
        logger.close();
        resolve();
        return;
      }
      server.close(() => {
        logger.close();
        resolve();
      });
    });
  }

  return { server, config, start, stop };
}

module.exports = { create_web_server };
