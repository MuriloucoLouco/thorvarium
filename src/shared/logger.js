'use strict';

const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
};

function format_user(user) {
  if (!user) return `${COLORS.magenta}<desconhecido>${COLORS.reset}`;
  return `${COLORS.magenta}${user.username}:${user.clientID}${COLORS.reset}`;
}

function create_logger({ debug_mode = false, silent = false } = {}) {
  function write(stream, level, color, msg, extra) {
    if (silent) return;
    const ts = new Date().toISOString();
    const prefix = `${COLORS.dim}${ts}${COLORS.reset} ${color}[${level}]${COLORS.reset}`;
    if (extra !== undefined) {
      const formatted = typeof extra === 'string' ? extra : JSON.stringify(extra);
      stream.write(`${prefix} ${msg} ${formatted}\n`);
    } else {
      stream.write(`${prefix} ${msg}\n`);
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
    format_user,
  };
}

module.exports = { create_logger, format_user };
