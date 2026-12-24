'use strict';

const { secure_text } = require('../shared/tools.js');
const { is_valid_xml_fragment } = require('../shared/protocol/xml.js');

const ALLOWED_RECADO_COLORS = new Set(['#0065FF', '#FF0000', '#00FF00', '#FF9900']);
// Remove caracteres de controle mantendo \t, \n e \r
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function sanitize_user_text(raw, max_length) {
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').replace(/\r?\n/g, ' ');
  if (cleaned.length === 0 || cleaned.length > max_length) {
    return null;
  }
  return secure_text(cleaned);
}

function parse_system_command(message, user, recipients, store, config) {
  const colon_idx = message.indexOf(':');
  if (colon_idx === -1) {
    return null;
  }

  // Pula o prefixo "/system/" (8 caracteres)
  const command = message.slice(8, colon_idx);
  const parameters = message.slice(colon_idx + 1);

  if (command === 'desafio') {
    if (parameters !== user.username) {
      return null;
    }
    if (recipients.length !== 1 || recipients[0].clientID === user.clientID) {
      return null;
    }
    return { kind: 'command', command: 'desafio', parameters, target: recipients[0] };
  }

  if (command === 'gamestart') {
    if (parameters !== user.username) {
      return null;
    }
    if (recipients.length !== 1 || !store.is_in_battle_with(user.clientID, recipients[0].clientID)) {
      return null;
    }
    return { kind: 'command', command: 'gamestart', parameters, target: recipients[0] };
  }

  if (command === 'sendchoices' || command === 'sendmoves') {
    if (recipients.length !== 1 || !store.is_in_battle_with(user.clientID, recipients[0].clientID)) {
      return null;
    }
    if (parameters.length === 0 || parameters.length > config.max_battle_payload_length) {
      return null;
    }
    if (!is_valid_xml_fragment(parameters)) {
      return null;
    }
    return { kind: 'command', command, parameters, target: recipients[0] };
  }

  if (command === 'afinou') {
    if (parameters !== '') {
      return null;
    }
    if (recipients.length !== 1 || recipients[0].clientID === user.clientID) {
      return null;
    }
    const target = recipients[0];
    const allowed =
      store.is_in_battle_with(user.clientID, target.clientID) ||
      store.has_challenge(target.clientID, user.clientID) ||
      store.get_battle_for_user(user.clientID) !== null;
    if (!allowed) {
      return null;
    }
    return { kind: 'command', command: 'afinou', parameters: '', target };
  }

  if (command === 'recado') {
    if (recipients.length !== 1 || !store.is_in_battle_with(user.clientID, recipients[0].clientID)) {
      return null;
    }
    // Versões do SWF variam o fechamento entre "</font><BR>" e "</font>\n\n".
    let suffix = null;
    if (parameters.endsWith('</font><BR>')) {
      suffix = '</font><BR>';
    } else if (parameters.endsWith('</font>\n\n')) {
      suffix = '</font>\n\n';
    }
    if (!suffix) {
      return null;
    }

    // Extrai "#RRGGBB" de <font color="#RRGGBB">
    const color = parameters.slice(13, 20);
    if (!ALLOWED_RECADO_COLORS.has(color)) {
      return null;
    }

    const expected_prefix = `<font color="${color}">${user.username} - `;
    if (!parameters.startsWith(expected_prefix)) {
      return null;
    }

    const raw_text = parameters.slice(expected_prefix.length, -suffix.length);
    const safe_text = sanitize_user_text(raw_text, config.max_chat_length);
    if (safe_text === null) {
      return null;
    }

    return {
      kind: 'command',
      command: 'recado',
      data: safe_text,
      color,
      target: recipients[0],
    };
  }

  return null;
}

function parse_private_message(message, user, recipients, store) {
  if (recipients.length !== 1 || recipients[0].clientID === user.clientID) {
    return null;
  }
  const target = recipients[0];

  // Versões diferentes do SWF variam entre terminar com " \n" ou "\n"
  const refused_base = `<font color="#33ff00">O jogador <font size="12" color="#ffffff">${user.username}</font> recusou seu desafio.</font>`;
  if (message === `${refused_base} \n` || message === `${refused_base}\n`) {
    if (!store.has_challenge(target.clientID, user.clientID)) return null;
    return { kind: 'privmsg', data: 'refused', target };
  }

  const accepted_base = `<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">${user.username}</font> aceitou seu desafio. Clique <a href="asfunction:jogar,${user.username}"><u>aqui</u></a> para jogar.</font>`;
  if (message === `${accepted_base} \n` || message === `${accepted_base}\n`) {
    if (!store.has_challenge(target.clientID, user.clientID)) return null;
    if (store.get_battle_for_user(user.clientID) || store.get_battle_for_user(target.clientID)) {
      return null;
    }
    return { kind: 'privmsg', data: 'accepted', target };
  }

  const opponent = store.get_opponent(user.clientID);
  if (opponent) {
    // Clientes Flash antigos/macOS enviam acentos em MacRoman (\x87 = á, \x8b = ã)
    const playing_latin1 = `<font color="#33ff00">O jogador <font size="12" color="#ffffff">${user.username}</font> est\xe1 numa batalha com <font size="12" color="#ffffff">${opponent.username}</font> e n\xe3o pode aceitar seu desafio.</font>`;
    const playing_mac_roman = `<font color="#33ff00">O jogador <font size="12" color="#ffffff">${user.username}</font> est\x87 numa batalha com <font size="12" color="#ffffff">${opponent.username}</font> e n\x8bo pode aceitar seu desafio.</font>`;

    if (message === `${playing_latin1} \n` || message === `${playing_latin1}\n`) {
      return { kind: 'privmsg', data: 'playing', target, opponent, is_mac_roman: false };
    }
    if (message === `${playing_mac_roman} \n` || message === `${playing_mac_roman}\n`) {
      return { kind: 'privmsg', data: 'playing', target, opponent, is_mac_roman: true };
    }
  }

  return null;
}

function parse_broadcast(message, user, store) {
  if (message === `<font color="#ffffff" size="12">${user.username} voltou para a sala.</font>\n`) {
    return { kind: 'broadcast', data: 'backtochat' };
  }

  const opponent = store.get_opponent(user.clientID);
  if (!opponent) {
    return null;
  }

  if (message === `<font color="#ffffff" size="12">Nova batalha! ${user.username} X ${opponent.username}.</font>\n`) {
    return { kind: 'broadcast', data: 'newbattle', opponent };
  }

  const won_prefix = `<font color="#ffffff" size="12">Batalha encerrada: ${user.username} derrotou ${opponent.username}. A batalha durou `;
  const end_suffix = ' rounds.</font>\n';
  if (message.startsWith(won_prefix) && message.endsWith(end_suffix)) {
    const rounds_str = message.slice(won_prefix.length, -end_suffix.length);
    if (/^[1-9]\d{0,3}$/.test(rounds_str)) {
      return { kind: 'broadcast', data: 'battle_won', opponent, rounds: Number.parseInt(rounds_str, 10) };
    }
  }

  const draw_prefix = `<font color="#ffffff" size="12">Batalha encerrada: ${user.username} e ${opponent.username} empataram. A batalha durou `;
  if (message.startsWith(draw_prefix) && message.endsWith(end_suffix)) {
    const rounds_str = message.slice(draw_prefix.length, -end_suffix.length);
    if (/^[1-9]\d{0,3}$/.test(rounds_str)) {
      return { kind: 'broadcast', data: 'battle_draw', opponent, rounds: Number.parseInt(rounds_str, 10) };
    }
  }

  return null;
}

function parse_chat(message, user, config) {
  const prefix = `<font size="12" color="#ffffff">[${user.username}]</font><font color="#cccccc"> `;
  const suffix = '</font>\n';
  if (!message.startsWith(prefix) || !message.endsWith(suffix)) {
    return null;
  }

  const raw_text = message.slice(prefix.length, -suffix.length);
  const safe_text = sanitize_user_text(raw_text, config.max_chat_length);
  if (safe_text === null) {
    return null;
  }

  return { kind: 'chat', data: safe_text };
}

function parse_message(message, user, recipients, { store, config } = {}) {
  const effective_config = config || { max_chat_length: 300, max_battle_payload_length: 16384 };

  if (typeof message !== 'string' || !user || !Array.isArray(recipients) || !store) {
    return { error: true, user, recipients };
  }

  let parsed = null;

  if (message.startsWith('/system/')) {
    parsed = parse_system_command(message, user, recipients, store, effective_config);
  } else {
    parsed =
      parse_private_message(message, user, recipients, store) ||
      parse_broadcast(message, user, store) ||
      parse_chat(message, user, effective_config);
  }

  if (!parsed) {
    return { error: true, user, recipients };
  }

  return {
    error: false,
    ...parsed,
    user,
    recipients,
  };
}

module.exports = { parse_message };
