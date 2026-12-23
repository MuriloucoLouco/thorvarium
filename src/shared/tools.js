'use strict';

const HEX_RE = /^[0-9a-fA-F]*$/;

// O cliente Flash trafega texto byte a byte em Latin-1/MacRoman (não UTF-8)
function decode_hex(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !HEX_RE.test(hex)) {
    return null;
  }
  return Buffer.from(hex, 'hex').toString('latin1');
}

function encode_text(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return null;
  }
  return Buffer.from(text, 'latin1').toString('hex').toUpperCase();
}

function secure_text(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function filter(room_users, recipient_list) {
  if (!Array.isArray(room_users)) return [];
  if (!recipient_list) {
    return [...room_users];
  }
  if (!Array.isArray(recipient_list) || recipient_list.length === 0) {
    return [];
  }

  const attrs = recipient_list[0] && recipient_list[0].$;
  if (!attrs || typeof attrs !== 'object') {
    return [];
  }

  const allowed_names = new Set();
  for (const key of Object.keys(attrs)) {
    const decoded = decode_hex(attrs[key]);
    if (decoded) {
      allowed_names.add(decoded);
    }
  }

  if (allowed_names.size === 0) return [];
  return room_users.filter((room_user) => allowed_names.has(room_user.username));
}

function cn(user) {
  if (!user) return '\x1b[35m<desconhecido>\x1b[0m';
  return `\x1b[35m${user.username}:${user.clientID}\x1b[0m`;
}

module.exports = {
  decode_hex,
  encode_text,
  secure_text,
  filter,
  cn,
};
