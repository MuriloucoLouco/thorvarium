'use strict';

const fs = require('node:fs');
const path = require('node:path');

const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
};

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function strip_ansi(str) {
  return typeof str === 'string' ? str.replace(ANSI_RE, '') : String(str);
}

function format_user(user) {
  if (!user) return `${COLORS.magenta}<desconhecido>${COLORS.reset}`;
  return `${COLORS.magenta}${user.username}:${user.clientID}${COLORS.reset}`;
}

function create_logger({
  debug_mode = false,
  silent = false,
  log_file = '',
  log_format = 'text',
  service = '',
  sink = null,
} = {}) {
  let file_stream = null;
  if (log_file && !sink) {
    try {
      const resolved = path.resolve(log_file);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      file_stream = fs.createWriteStream(resolved, { flags: 'a', encoding: 'utf8' });
      file_stream.on('error', () => {
        file_stream = null;
      });
    } catch (_) {
      file_stream = null;
    }
  }

  const use_json = String(log_format).toLowerCase() === 'json';

  function write(stream, level, color, msg, extra) {
    const ts = new Date().toISOString();

    if (!silent) {
      const prefix = `${COLORS.dim}${ts}${COLORS.reset} ${color}[${level}]${COLORS.reset}`;
      if (extra !== undefined) {
        const formatted = typeof extra === 'string' ? extra : JSON.stringify(extra);
        stream.write(`${prefix} ${msg} ${formatted}\n`);
      } else {
        stream.write(`${prefix} ${msg}\n`);
      }
    }

    if (sink && typeof sink.write === 'function') {
      try {
        const record = { ts, level, msg: strip_ansi(msg) };
        if (service) record.service = service;
        if (extra !== undefined) record.extra = extra;
        sink.write(record);
      } catch (_) {
        // Nunca deixar erro de sink de log recursivamente quebrar o logger
      }
    }

    if (file_stream && file_stream.writable) {
      const clean_msg = strip_ansi(msg);
      if (use_json) {
        const record = { ts, level };
        if (service) record.service = service;
        record.msg = clean_msg;
        if (extra !== undefined) record.extra = extra;
        file_stream.write(`${JSON.stringify(record)}\n`);
      } else {
        const svc = service ? ` [${service}]` : '';
        const extra_str = extra !== undefined
          ? ` ${typeof extra === 'string' ? strip_ansi(extra) : JSON.stringify(extra)}`
          : '';
        file_stream.write(`${ts} [${level}]${svc} ${clean_msg}${extra_str}\n`);
      }
    }
  }

  return {
    debug(msg, extra) {
      if (!debug_mode) return;
      write(process.stdout, 'DEBUG', COLORS.cyan, msg, extra);
    },
    info(msg, extra) {
      write(process.stdout, 'INFO', COLORS.green, msg, extra);
    },
    warn(msg, extra) {
      write(process.stderr, 'WARN', COLORS.yellow, msg, extra);
    },
    error(msg, extra) {
      write(process.stderr, 'ERROR', COLORS.red, msg, extra);
    },
    close() {
      if (file_stream) {
        file_stream.end();
        file_stream = null;
      }
    },
    format_user,
  };
}

module.exports = { create_logger, format_user, strip_ansi };
