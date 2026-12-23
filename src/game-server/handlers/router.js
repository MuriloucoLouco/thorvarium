'use strict';

const { decode_hex, filter } = require('../../shared/tools.js');
const { parse_message } = require('../chat.js');
const responses = require('../responses.js');
const { safe_write } = require('../../shared/protocol/framing.js');
const {
  build_exception,
  build_login_rejected,
  build_login_accepted,
  build_logout_accepted,
  build_participant_entered,
  build_participant_exited,
  build_room_enter_accepted,
  build_room_exit_accepted,
  build_room_action,
} = require('../../shared/protocol/xml.js');

// Letras ASCII, dígitos, _, ., -, [, ], e letras acentuadas Latin-1 (excluindo × e ÷)
const VALID_USERNAME_RE = /^[0-9a-zA-Z_.\-\[\]\xC0-\xD6\xD8-\xF6\xF8-\xFF]+$/;

// xml2js devolve string direta ou objeto { _: texto } quando a tag tem atributos
function extract_text_content(node_arr) {
  if (!Array.isArray(node_arr) || node_arr.length === 0) return null;
  const first = node_arr[0];
  if (typeof first === 'string') return first;
  if (first && typeof first._ === 'string') return first._;
  return null;
}

function send(ctx, socket, payload) {
  return safe_write(socket, payload, ctx.config.max_write_queue_bytes);
}

function broadcast_exit(ctx, roomID, user) {
  if (!roomID || !user) return;
  const room_users = ctx.store.get_room_users(roomID);
  if (room_users.length === 0) return;

  const xml = build_participant_exited(roomID, user);
  for (const room_user of room_users) {
    send(ctx, room_user.socket, xml);
  }
}

function disconnect_user(ctx, user) {
  if (!user) return;
  const removed = ctx.store.remove_user(user.clientID);
  if (!removed) return;

  if (removed.roomID) {
    broadcast_exit(ctx, removed.roomID, removed.user);
  }
  if (removed.opponent) {
    ctx.logger.info(
      `Batalha encerrada por desconexão: ${ctx.logger.format_user(removed.user)} saiu, liberando ${ctx.logger.format_user(removed.opponent)}`
    );
  }
}

function handle_login(ctx, xml, socket) {
  const node = xml['System.Login'] && xml['System.Login'][0];
  const msgID = node && node.$ && node.$.msgID;
  if (!msgID) return build_exception(0);

  if (!ctx.moderation.allow_login(socket)) {
    ctx.logger.warn(`Rate limit de login excedido para ${socket.remoteAddress}`);
    return build_login_rejected('rate_limit', msgID);
  }

  const encoded_username = extract_text_content(node.Username);
  const username = decode_hex(encoded_username);
  if (!username) {
    return build_exception(msgID);
  }

  const existing_on_socket = ctx.store.get_user_by_socket(socket);
  if (existing_on_socket) {
    disconnect_user(ctx, existing_on_socket);
  }

  if (username.length > ctx.config.max_username_length) {
    return build_login_rejected('size', msgID);
  }

  if (!VALID_USERNAME_RE.test(username)) {
    return build_login_rejected('characters', msgID);
  }

  if (ctx.moderation.is_reserved_username(username)) {
    return build_login_rejected('reserved', msgID);
  }

  const created = ctx.store.create_user(username, socket);
  if (created.error) {
    return build_login_rejected(created.error, msgID);
  }

  ctx.logger.info(`Usuário logado: ${ctx.logger.format_user(created.user)}`);
  return build_login_accepted(msgID, created.user.clientID);
}

function handle_logout(ctx, xml, socket) {
  const node = xml['System.Logout'] && xml['System.Logout'][0];
  const attrs = node && node.$;
  const msgID = attrs && attrs.msgID;
  const clientID = attrs && attrs.clientID;

  if (!msgID) return build_exception(0);

  const user = ctx.store.get_user_by_id(clientID);
  if (!user || user.socket !== socket) {
    return build_exception(msgID);
  }

  ctx.logger.info(`Usuário deslogado: ${ctx.logger.format_user(user)}`);
  disconnect_user(ctx, user);
  return build_logout_accepted(msgID);
}

function handle_room_enter(ctx, xml, socket) {
  const node = xml['Room.Enter'] && xml['Room.Enter'][0];
  const attrs = node && node.$;
  const msgID = attrs && attrs.msgID;
  const roomID = attrs && attrs.roomID;
  const clientID = attrs && attrs.clientID;

  if (!msgID) return build_exception(0);

  const user = ctx.store.get_user_by_id(clientID);
  if (!roomID || roomID.length > 64 || !user || user.socket !== socket) {
    return build_exception(msgID);
  }

  const { previous_room_id } = ctx.store.enter_room(user.clientID, roomID);
  if (previous_room_id && previous_room_id !== roomID) {
    broadcast_exit(ctx, previous_room_id, user);
  }

  const room_users = ctx.store.get_room_users(roomID);
  ctx.logger.info(`Usuário ${ctx.logger.format_user(user)} entrou na sala ${roomID}`);

  if (previous_room_id !== roomID) {
    const entered_xml = build_participant_entered(roomID, user);
    for (const room_user of room_users) {
      if (room_user.clientID === user.clientID) continue;
      send(ctx, room_user.socket, entered_xml);
    }
  }

  return build_room_enter_accepted(msgID, user, room_users);
}

function handle_room_exit(ctx, xml, socket) {
  const node = xml['Room.Exit'] && xml['Room.Exit'][0];
  const attrs = node && node.$;
  const msgID = attrs && attrs.msgID;
  const roomID = attrs && attrs.roomID;
  const clientID = attrs && attrs.clientID;

  if (!msgID) return build_exception(0);

  const user = ctx.store.get_user_by_id(clientID);
  if (!roomID || !user || user.socket !== socket || user.roomID !== roomID) {
    return build_exception(msgID);
  }

  ctx.store.leave_room(user.clientID);
  ctx.store.end_battle_for_user(user.clientID);
  ctx.store.clear_challenges_for_user(user.clientID);

  const room_users = ctx.store.get_room_users(roomID);
  ctx.logger.info(`Usuário ${ctx.logger.format_user(user)} saiu da sala ${roomID}`);

  broadcast_exit(ctx, roomID, user);
  return build_room_exit_accepted(msgID, user, room_users.length);
}

function interpret_command(ctx, action) {
  const { user } = action;
  const { store, logger } = ctx;

  if (action.command === 'desafio') {
    store.create_challenge(user.clientID, action.target.clientID);
    logger.info(`[${user.roomID}] Novo desafio: ${logger.format_user(user)} para ${logger.format_user(action.target)}`);
    return `/system/desafio:${action.parameters}`;
  }

  if (action.command === 'gamestart') {
    logger.info(`[${user.roomID}] Nova batalha: ${logger.format_user(user)} X ${logger.format_user(action.target)}`);
    return `/system/gamestart:${action.parameters}`;
  }

  if (action.command === 'afinou') {
    if (store.is_in_battle_with(user.clientID, action.target.clientID)) {
      store.end_battle_for_user(user.clientID);
    } else {
      store.remove_challenge(action.target.clientID, user.clientID);
    }
    logger.info(`[${user.roomID}] Desistiu: ${logger.format_user(user)} X ${logger.format_user(action.target)}`);
    return '/system/afinou:';
  }

  if (action.command === 'recado') {
    logger.info(`[${user.roomID}] Recado: ${logger.format_user(user)} para ${logger.format_user(action.target)}: ${action.data}`);
    return `/system/recado:${responses.recado(user, action.data, action.color)}`;
  }

  // sendchoices / sendmoves
  return `/system/${action.command}:${action.parameters}`;
}

function interpret_privmsg(ctx, action) {
  const { user } = action;
  const { store, logger } = ctx;

  if (action.data === 'accepted') {
    store.start_battle(action.target.clientID, user.clientID);
    logger.info(`[${user.roomID}] Desafio aceito: ${logger.format_user(user)} para ${logger.format_user(action.target)}`);
    return responses.accepted(user);
  }

  if (action.data === 'refused') {
    store.remove_challenge(action.target.clientID, user.clientID);
    logger.info(`[${user.roomID}] Desafio recusado: ${logger.format_user(user)} para ${logger.format_user(action.target)}`);
    return responses.refused(user);
  }

  if (action.data === 'playing') {
    store.remove_challenge(action.target.clientID, user.clientID);
    logger.info(`[${user.roomID}] Ocupado: ${logger.format_user(user)} em batalha com ${logger.format_user(action.opponent)}`);
    return responses.playing(user, action.opponent, action.is_mac_roman);
  }

  return null;
}

function interpret_broadcast(ctx, action) {
  const { user } = action;
  const { store, logger } = ctx;

  if (action.data === 'newbattle') {
    logger.info(`[${user.roomID}] Broadcast: Nova batalha, ${logger.format_user(user)} X ${logger.format_user(action.opponent)}`);
    return responses.newbattle(user, action.opponent);
  }

  if (action.data === 'battle_won') {
    store.end_battle_for_user(user.clientID);
    logger.info(`[${user.roomID}] Broadcast: ${logger.format_user(user)} derrotou ${logger.format_user(action.opponent)} (${action.rounds} rounds)`);
    return responses.battle_won(user, action.opponent, action.rounds);
  }

  if (action.data === 'battle_draw') {
    store.end_battle_for_user(user.clientID);
    logger.info(`[${user.roomID}] Broadcast: ${logger.format_user(user)} e ${logger.format_user(action.opponent)} empataram (${action.rounds} rounds)`);
    return responses.battle_draw(user, action.opponent, action.rounds);
  }

  if (action.data === 'backtochat') {
    store.end_battle_for_user(user.clientID);
    logger.info(`[${user.roomID}] Broadcast: ${logger.format_user(user)} voltou para a sala.`);
    return responses.backtochat(user);
  }

  return null;
}

function interpret_action(ctx, action) {
  if (action.kind === 'command') return interpret_command(ctx, action);
  if (action.kind === 'privmsg') return interpret_privmsg(ctx, action);
  if (action.kind === 'broadcast') return interpret_broadcast(ctx, action);

  if (action.kind === 'chat') {
    ctx.logger.info(`[${action.user.roomID}] Mensagem de ${ctx.logger.format_user(action.user)}: ${action.data}`);
    return responses.chat(action.user, action.data);
  }

  return null;
}

function handle_room_action(ctx, xml, socket) {
  const node = xml['Room.Action'] && xml['Room.Action'][0];
  const attrs = node && node.$;
  const roomID = attrs && attrs.roomID;
  const clientID = attrs && attrs.clientID;
  const encoded_chat = extract_text_content(node && node.Chat);
  const message = decode_hex(encoded_chat);

  if (!roomID || !clientID || !message) {
    return build_exception(0);
  }

  const user = ctx.store.get_user_by_id(clientID);
  if (!user || user.socket !== socket || user.roomID !== roomID) {
    return build_exception(0);
  }

  const room_users = ctx.store.get_room_users(roomID);
  const filtered_list = filter(room_users, node.RecipientList);
  if (filtered_list.length === 0) {
    return build_exception(0);
  }

  const action = parse_message(message, user, filtered_list, { store: ctx.store, config: ctx.config });
  ctx.logger.debug('Ação parseada:', { kind: action.kind, command: action.command, data: action.data, error: action.error });
  if (action.error) {
    return build_exception(0);
  }

  // Rate limit em ações propensas a spam (chat, recado, desafio)
  const is_rate_limited =
    action.kind === 'chat' ||
    (action.kind === 'command' && (action.command === 'recado' || action.command === 'desafio'));

  if (is_rate_limited && !ctx.moderation.allow_chat(socket)) {
    ctx.logger.warn(`[${user.roomID}] Rate limit excedido por ${ctx.logger.format_user(user)}`);
    return build_exception(0, 'Muitas mensagens em pouco tempo. Aguarde um instante.', 'rate_limit');
  }

  const response_message = interpret_action(ctx, action);
  if (!response_message) {
    return build_exception(0);
  }

  const res_xml = build_room_action(user.username, roomID, response_message);
  if (!res_xml) {
    return build_exception(0);
  }

  for (const recipient of filtered_list) {
    send(ctx, recipient.socket, res_xml);
  }

  return null;
}

function handle_heartbeat(ctx, socket) {
  const user = ctx.store.get_user_by_socket(socket);
  if (user) {
    ctx.logger.debug(`Heartbeat de ${ctx.logger.format_user(user)}`);
  } else {
    ctx.logger.debug(`Heartbeat de ${socket.remoteAddress}`);
  }
  return null;
}

function route_message(ctx, xml_root, socket) {
  try {
    if ('policy-file-request' in xml_root) return ctx.policy_xml;
    if ('System.Login' in xml_root) return handle_login(ctx, xml_root, socket);
    if ('System.Logout' in xml_root) return handle_logout(ctx, xml_root, socket);
    if ('System.Heartbeat' in xml_root) return handle_heartbeat(ctx, socket);
    if ('Room.Enter' in xml_root) return handle_room_enter(ctx, xml_root, socket);
    if ('Room.Exit' in xml_root) return handle_room_exit(ctx, xml_root, socket);
    if ('Room.Action' in xml_root) return handle_room_action(ctx, xml_root, socket);
    return build_exception(0);
  } catch (err) {
    ctx.logger.error('Erro inesperado ao processar requisição:', err.message);
    return build_exception(0);
  }
}

function create_router(ctx) {
  return {
    route: (xml_root, socket) => route_message(ctx, xml_root, socket),
    disconnect_user: (user) => disconnect_user(ctx, user),
  };
}

module.exports = { create_router };
