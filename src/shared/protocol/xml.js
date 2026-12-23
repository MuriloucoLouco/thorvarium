'use strict';

const fs = require('fs');
const path = require('path');
const xml2js = require('xml2js');
const builder = require('xmlbuilder');
const { encode_text } = require('../tools.js');

const DEFAULT_POLICY_XML = [
  '<?xml version="1.0"?>',
  '<!DOCTYPE cross-domain-policy SYSTEM "http://www.adobe.com/xml/dtds/cross-domain-policy.dtd">',
  '<cross-domain-policy>',
  '   <site-control permitted-cross-domain-policies="master-only"/>',
  '   <allow-access-from domain="*" to-ports="*" />',
  '</cross-domain-policy>',
].join('\n');

// Bloqueia declarações XML usadas em ataques XXE
const DISALLOWED_XML_RE = /<!(?:DOCTYPE|ENTITY)\b/i;

const LOGIN_REASONS = {
  username: 'Nome de usuário já utilizado.',
  reserved: 'Nome de usuário reservado.',
  server_full: 'Servidor cheio.',
  characters: 'Caracteres invalidos. Caracteres permitidos: 0-9, a-z, A-Z, ., -, _, [ ] e acentos.',
  size: 'Username muito grande.',
  rate_limit: 'Muitas tentativas de login. Aguarde alguns segundos.',
};

function load_policy_xml(policy_path) {
  try {
    const resolved = policy_path || path.join(__dirname, '../../../config/policy.xml');
    return fs.readFileSync(resolved, 'utf8');
  } catch (_) {
    return DEFAULT_POLICY_XML;
  }
}

function parse_xml_message(raw_message) {
  if (typeof raw_message !== 'string') {
    return { ok: false, error: new Error('Invalid message type') };
  }

  const trimmed = raw_message.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: new Error('Empty XML message') };
  }

  if (DISALLOWED_XML_RE.test(trimmed)) {
    return { ok: false, error: new Error('Disallowed XML declaration') };
  }

  // Envolve em <root> para o xml2js aceitar fragmentos soltos do protocolo
  const wrapped = `<root>${trimmed}</root>`;
  const parser = new xml2js.Parser();
  let parse_err = null;
  let result = null;

  try {
    parser.parseString(wrapped, (err, parsed) => {
      parse_err = err;
      result = parsed;
    });
  } catch (err) {
    return { ok: false, error: err };
  }

  if (parse_err || !result || !result.root || typeof result.root !== 'object') {
    return { ok: false, error: parse_err || new Error('Malformed XML') };
  }

  return { ok: true, root: result.root };
}

function is_valid_xml_fragment(fragment) {
  if (typeof fragment !== 'string' || fragment.trim().length === 0) {
    return false;
  }
  return parse_xml_message(fragment).ok;
}

function build_exception(msgID, reason = 'Erro na requisição.', reasonID = 'server_error') {
  const root = builder.create('Exception', { headless: true });
  root.att('reason', reason);
  root.att('reasonID', reasonID);
  root.att('msgID', msgID || 0);
  return root.end();
}

function build_login_rejected(reasonID, msgID) {
  const root = builder.create('Rejected', { headless: true });
  root.att('msgID', msgID || 0);
  root.att('reason', LOGIN_REASONS[reasonID] || 'Login rejeitado.');
  root.att('reasonID', reasonID);
  return root.end();
}

function build_login_accepted(msgID, clientID) {
  const root = builder.create('Accepted', { headless: true });
  root.att('msgID', msgID);
  root.ele('Ticket').txt(String(clientID));
  return root.end();
}

function build_logout_accepted(msgID) {
  const root = builder.create('Accepted', { headless: true });
  root.att('msgID', msgID);
  return root.end();
}

function build_participant_entered(roomID, user) {
  const root = builder.create('Room.ParticipantEntered', { headless: true });
  root.att('roomID', roomID);
  root.att('username', user.username);
  root.att('groupID', user.groupID);
  root.att('seatID', user.seatID);
  return root.end();
}

function build_participant_exited(roomID, user) {
  const root = builder.create('Room.ParticipantExited', { headless: true });
  root.att('roomID', roomID);
  root.att('username', user.username);
  root.att('groupID', user.groupID);
  root.att('seatID', user.seatID);
  return root.end();
}

function build_room_enter_accepted(msgID, user, room_users) {
  const root = builder.create('Accepted', { headless: true });
  root.att('msgID', msgID);
  root.att('groupID', user.groupID);
  root.att('seatID', user.seatID);
  root.att('roomCount', room_users.length);

  const participant_list = root.ele('ParticipantList');
  participant_list.att('groupID', user.groupID);
  for (const room_user of room_users) {
    const participant = participant_list.ele('Participant');
    participant.att('username', room_user.username);
    participant.att('groupID', room_user.groupID);
    participant.att('seatID', room_user.seatID);
  }

  return root.end();
}

function build_room_exit_accepted(msgID, user, remaining_count) {
  const root = builder.create('Accepted', { headless: true });
  root.att('msgID', msgID);
  root.att('groupID', user.groupID);
  root.att('seatID', user.seatID);
  root.att('roomCount', remaining_count);
  return root.end();
}

function build_room_action(username, roomID, response_message) {
  const encoded = encode_text(response_message);
  if (!encoded) return null;

  const root = builder.create('Room.Action', { headless: true });
  root.att('username', username);
  root.att('roomID', roomID);
  const chat = root.ele('Chat');
  chat.att('encoding', 'text/binhex');
  chat.txt(encoded);
  return root.end();
}

function build_heartbeat() {
  return builder.create('System.Heartbeat', { headless: true }).end();
}

module.exports = {
  load_policy_xml,
  parse_xml_message,
  is_valid_xml_fragment,
  build_exception,
  build_login_rejected,
  build_login_accepted,
  build_logout_accepted,
  build_participant_entered,
  build_participant_exited,
  build_room_enter_accepted,
  build_room_exit_accepted,
  build_room_action,
  build_heartbeat,
};
