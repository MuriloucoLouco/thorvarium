'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const FFDK_HEARTBEAT_FRAME = Buffer.from('<System.Heartbeat/>\0', 'latin1');

function build_ws_frame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

function get_client_ip(req, trust_proxy) {
  if (trust_proxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) {
        return parts[parts.length - 1];
      }
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function get_expected_protocol(req, trust_proxy) {
  if (trust_proxy) {
    const xfp = req.headers['x-forwarded-proto'];
    if (typeof xfp === 'string' && xfp.trim().length > 0) {
      const first = xfp.split(',')[0].trim().toLowerCase();
      if (first === 'http' || first === 'https') {
        return `${first}:`;
      }
    }
  }
  return req.socket && req.socket.encrypted ? 'https:' : 'http:';
}

function is_origin_allowed(req, allowed_origins, trust_proxy = false) {
  const origin = req.headers.origin;
  if (!origin) {
    return true;
  }
  if (Array.isArray(allowed_origins) && allowed_origins.length > 0) {
    return allowed_origins.includes(origin);
  }
  const host = req.headers.host;
  if (!host) {
    return false;
  }
  try {
    const parsed = new URL(origin);
    const expected_protocol = get_expected_protocol(req, trust_proxy);
    return parsed.protocol === expected_protocol && parsed.host === host;
  } catch (_) {
    return false;
  }
}

function reject_upgrade(socket, status_line) {
  if (!socket.destroyed && socket.writable) {
    socket.write(`HTTP/1.1 ${status_line}\r\nConnection: close\r\n\r\n`);
  }
  socket.destroy();
}

function normalize_ip(ip) {
  if (!ip) {
    return 'unknown';
  }
  if (ip.startsWith('::ffff:')) {
    return ip.slice(7);
  }
  return ip;
}

function create_ws_proxy({
  game_host,
  game_port,
  max_connections_per_ip = 10,
  max_frame_bytes = 128 * 1024,
  max_write_queue_bytes = 256 * 1024,
  ping_interval_ms = 25000,
  trust_proxy = false,
  allowed_origins = null,
  banned_ips = [],
  logger,
}) {
  const connections_by_ip = new Map();
  const active_sockets = new Set();
  const banned_set = new Set(banned_ips.map(normalize_ip));

  function release_ip(ip) {
    const current = connections_by_ip.get(ip) || 0;
    if (current <= 1) {
      connections_by_ip.delete(ip);
    } else {
      connections_by_ip.set(ip, current - 1);
    }
  }

  function handle_upgrade(req, ws_socket, head) {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname !== '/ws') {
      reject_upgrade(ws_socket, '404 Not Found');
      return;
    }

    const upgrade_hdr = String(req.headers.upgrade || '').toLowerCase();
    const ws_key = req.headers['sec-websocket-key'];
    if (upgrade_hdr !== 'websocket' || typeof ws_key !== 'string' || ws_key.length === 0) {
      reject_upgrade(ws_socket, '400 Bad Request');
      return;
    }

    if (!is_origin_allowed(req, allowed_origins, trust_proxy)) {
      logger.warn(`Origin bloqueada no WS proxy: ${req.headers.origin}`);
      reject_upgrade(ws_socket, '403 Forbidden');
      return;
    }

    const ip = normalize_ip(get_client_ip(req, trust_proxy));
    if (banned_set.has(ip)) {
      logger.warn(`Conexão WS recusada de IP banido: ${ip}`);
      reject_upgrade(ws_socket, '403 Forbidden');
      return;
    }
    const current = connections_by_ip.get(ip) || 0;
    if (current >= max_connections_per_ip) {
      logger.warn(`Limite de conexões WS atingido para ${ip}`);
      reject_upgrade(ws_socket, '429 Too Many Requests');
      return;
    }
    connections_by_ip.set(ip, current + 1);

    const accept = crypto.createHash('sha1').update(ws_key + WS_GUID).digest('base64');
    ws_socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n'
    );

    const tcp_socket = net.createConnection({ host: game_host, port: game_port });
    active_sockets.add(ws_socket);
    active_sockets.add(tcp_socket);

    let closed = false;
    let ping_timer = null;
    function cleanup() {
      if (closed) {
        return;
      }
      closed = true;
      if (ping_timer) {
        clearInterval(ping_timer);
        ping_timer = null;
      }
      release_ip(ip);
      active_sockets.delete(ws_socket);
      active_sockets.delete(tcp_socket);
      if (!ws_socket.destroyed) {
        ws_socket.destroy();
      }
      if (!tcp_socket.destroyed) {
        tcp_socket.destroy();
      }
    }

    if (ping_interval_ms > 0) {
      ping_timer = setInterval(() => {
        if (closed || ws_socket.destroyed || !ws_socket.writable) {
          cleanup();
          return;
        }
        ws_socket.write(build_ws_frame(0x09, Buffer.alloc(0)));
      }, ping_interval_ms);
      if (typeof ping_timer.unref === 'function') {
        ping_timer.unref();
      }
    }

    // Bufferiza frames enviados pelo cliente antes da conexão TCP concluir
    const pending_tcp_writes = [];
    let pending_tcp_bytes = 0;
    let tcp_ready = false;
    let last_tcp_byte_was_null = true;

    function forward_to_tcp(buf) {
      if (closed || buf.length === 0) {
        return;
      }
      if (!tcp_ready) {
        if (pending_tcp_bytes + buf.length > max_frame_bytes) {
          logger.warn(`Buffer pré-conexão TCP excedeu limite (${pending_tcp_bytes + buf.length} bytes) de ${ip}`);
          cleanup();
          return;
        }
        pending_tcp_writes.push(buf);
        pending_tcp_bytes += buf.length;
        last_tcp_byte_was_null = buf[buf.length - 1] === 0;
        return;
      }
      if (!tcp_socket.destroyed && tcp_socket.writable) {
        if (tcp_socket.writableLength > max_write_queue_bytes) {
          logger.warn(`Fila de escrita TCP excedeu limite para ${ip}`);
          cleanup();
          return;
        }
        tcp_socket.write(buf);
        last_tcp_byte_was_null = buf[buf.length - 1] === 0;
      }
    }

    tcp_socket.on('connect', () => {
      tcp_ready = true;
      for (const chunk of pending_tcp_writes) {
        if (!tcp_socket.destroyed && tcp_socket.writable) {
          tcp_socket.write(chunk);
        }
      }
      pending_tcp_writes.length = 0;
      pending_tcp_bytes = 0;
    });

    tcp_socket.on('data', (chunk) => {
      if (closed || ws_socket.destroyed || !ws_socket.writable) {
        return;
      }
      if (ws_socket.writableLength > max_write_queue_bytes) {
        logger.warn(`Fila de escrita WS excedeu limite (cliente lento) para ${ip}`);
        cleanup();
        return;
      }
      ws_socket.write(build_ws_frame(0x02, chunk));
    });

    tcp_socket.on('error', (err) => {
      logger.debug(`Erro TCP upstream no WS proxy (${ip}): ${err.message}`);
      if (!ws_socket.destroyed && ws_socket.writable) {
        ws_socket.end(build_ws_frame(0x08, Buffer.alloc(0)));
      }
      cleanup();
    });

    tcp_socket.on('close', () => {
      if (!ws_socket.destroyed && ws_socket.writable) {
        ws_socket.end(build_ws_frame(0x08, Buffer.alloc(0)));
      }
      cleanup();
    });

    let ws_buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

    function process_ws_buffer() {
      while (ws_buffer.length >= 2) {
        const b0 = ws_buffer[0];
        const b1 = ws_buffer[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payload_len = b1 & 0x7f;
        let offset = 2;

        if (payload_len === 126) {
          if (ws_buffer.length < 4) {
            return;
          }
          payload_len = ws_buffer.readUInt16BE(2);
          offset = 4;
        } else if (payload_len === 127) {
          if (ws_buffer.length < 10) {
            return;
          }
          const big_len = ws_buffer.readBigUInt64BE(2);
          if (big_len > BigInt(max_frame_bytes)) {
            cleanup();
            return;
          }
          payload_len = Number(big_len);
          offset = 10;
        }

        if (payload_len > max_frame_bytes) {
          logger.warn(`Frame WS excedeu limite (${payload_len} bytes) de ${ip}`);
          cleanup();
          return;
        }

        const mask_len = masked ? 4 : 0;
        const total_len = offset + mask_len + payload_len;
        if (ws_buffer.length < total_len) {
          return;
        }

        let payload = Buffer.from(ws_buffer.subarray(offset + mask_len, total_len));
        if (masked) {
          const mask = ws_buffer.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] ^= mask[i & 3];
          }
        }
        ws_buffer = ws_buffer.subarray(total_len);

        if (opcode === 0x08) {
          if (!ws_socket.destroyed && ws_socket.writable) {
            ws_socket.end(build_ws_frame(0x08, Buffer.alloc(0)));
          }
          cleanup();
          return;
        }
        if (opcode === 0x09) {
          if (!ws_socket.destroyed && ws_socket.writable) {
            ws_socket.write(build_ws_frame(0x0a, payload));
          }
          continue;
        }
        if (opcode === 0x0a) {
          // Navegador respondeu Pong (mesmo com aba em segundo plano e Ruffle pausado):
          // renova o heartbeat FFDK no game-server se não houver pacote XML pela metade.
          if (tcp_ready && last_tcp_byte_was_null) {
            forward_to_tcp(FFDK_HEARTBEAT_FRAME);
          }
          continue;
        }
        if (opcode === 0x00 || opcode === 0x01 || opcode === 0x02) {
          forward_to_tcp(payload);
        }
      }
    }

    if (ws_buffer.length > 0) {
      process_ws_buffer();
    }

    ws_socket.on('data', (chunk) => {
      if (closed) {
        return;
      }
      if (ws_buffer.length + chunk.length > max_frame_bytes * 2) {
        logger.warn(`Buffer WS excedeu limite (${ws_buffer.length + chunk.length} bytes) de ${ip}`);
        cleanup();
        return;
      }
      if (ws_buffer.length === 0) {
        ws_buffer = chunk;
      } else {
        ws_buffer = Buffer.concat([ws_buffer, chunk]);
      }
      process_ws_buffer();
    });

    ws_socket.on('end', () => cleanup());
    ws_socket.on('error', () => cleanup());
    ws_socket.on('close', () => cleanup());
  }

  function close_all() {
    for (const sock of active_sockets) {
      sock.destroy();
    }
    active_sockets.clear();
    connections_by_ip.clear();
  }

  return { handle_upgrade, close_all };
}

module.exports = { create_ws_proxy, build_ws_frame };
