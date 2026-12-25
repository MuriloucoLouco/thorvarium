'use strict';

const { decode_hex, filter, secure_text } = require('../../shared/tools.js');
const { parse_message } = require('../chat.js');
const responses = require('../responses.js');
const { BattleEngine } = require('../engine/battle_engine.js');
const { validate_choices, validate_moves } = require('../engine/validator.js');
const { build_motd, handle_chat_command, mask_sensitive_command, clear_identify_timer } = require('../commands.js');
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
  if (!Array.isArray(node_arr) || node_arr.length === 0) {
    return null;
  }
  const first = node_arr[0];
  if (typeof first === 'string') {
    return first;
  }
  if (first && typeof first._ === 'string') {
    return first._;
  }
  return null;
}

function send(ctx, socket, payload) {
  return safe_write(socket, payload, ctx.config.max_write_queue_bytes);
}

function broadcast_exit(ctx, roomID, user) {
  if (!roomID || !user) {
    return;
  }
  const room_users = ctx.store.get_room_users(roomID);
  if (room_users.length === 0) {
    return;
  }

  const xml = build_participant_exited(roomID, user);
  for (const room_user of room_users) {
    send(ctx, room_user.socket, xml);
  }
}

const ABORTED_SENTINEL = Symbol('BATTLE_ABORTED');

function get_room_engine_version(roomID) {
  if (roomID === 'Thorvarium2') return 'v2';
  if (roomID === 'Thorvarium' || roomID === 'thorvarium') return 'v1';
  return null;
}

function classify_result_mismatch_severity(engine, reported_kind, expected_winner_team) {
  if (!engine || !engine.initialized || engine.round === 0) {
    return 'hard';
  }
  const alive1 = engine.get_team_ships(1, true);
  const alive2 = engine.get_team_ships(2, true);
  const sum_hp = (arr) => arr.reduce((acc, s) => acc + Math.max(0, s.hp), 0);

  if (reported_kind === 'battle_won') {
    const loser_alive = expected_winner_team === 1 ? alive2 : alive1;
    // Se o perdedor ainda tem >1 nave viva ou >150 HP no motor, é vitória forjada clara
    if (loser_alive.length > 1 || sum_hp(loser_alive) > 150) {
      return 'hard';
    }
    return 'soft';
  }

  // battle_draw: só é soft se ambos estiverem no limite (<=1 nave e <=150 HP cada)
  if (alive1.length > 1 || alive2.length > 1 || sum_hp(alive1) > 150 || sum_hp(alive2) > 150) {
    return 'hard';
  }
  return 'soft';
}

function handle_authoritative_violation(
  ctx,
  battle,
  engine_entry,
  offender,
  opponent,
  { command, code, reason, severity = 'hard', xml = '' }
) {
  const snapshot = engine_entry && engine_entry.engine && engine_entry.engine.initialized
    ? engine_entry.engine.get_snapshot()
    : null;

  if (battle && ctx.recorder && typeof ctx.recorder.record_violation === 'function') {
    ctx.recorder.record_violation(battle.id, {
      sender: offender ? offender.username : '',
      command,
      code,
      reason,
      xml,
      snapshot,
    });
  }

  const mode = (ctx.config && ctx.config.authoritative_mode) || 'balanced';
  const roomID = (offender && offender.roomID) || (opponent && opponent.roomID) || 'Thorvarium2';

  if (mode === 'audit') {
    ctx.logger.warn(
      `[${roomID}] [AUDIT] Violação #${battle ? battle.id : '?'} (${code}/${severity}) envolvendo ${offender ? ctx.logger.format_user(offender) : '?'}: ${reason}`
    );
    return null;
  }

  if (mode === 'balanced' && severity === 'soft') {
    ctx.logger.warn(
      `[${roomID}] [SOFT] Divergência #${battle ? battle.id : '?'} (${code}) envolvendo ${offender ? ctx.logger.format_user(offender) : '?'}: ${reason}`
    );
    return null;
  }

  return abort_battle_with_reason(ctx, battle, offender, opponent, code, reason);
}

function get_engine_rounds(ctx, battle_id) {
  const entry = battle_id && ctx.battle_engines ? ctx.battle_engines.get(battle_id) : null;
  if (entry && entry.engine && Number.isInteger(entry.engine.round) && entry.engine.round > 0) {
    return entry.engine.round;
  }
  return null;
}

function abort_battle_with_reason(ctx, battle, offender, opponent, reason_code, reason_text) {
  const rounds = battle ? get_engine_rounds(ctx, battle.id) : null;
  if (battle && ctx.battle_engines) {
    ctx.battle_engines.delete(battle.id);
  }
  if (offender) {
    ctx.store.end_battle_for_user(offender.clientID);
  }

  const roomID = (offender && offender.roomID) || (opponent && opponent.roomID) || 'Thorvarium2';
  const safe_reason = secure_text(reason_text || 'Inconsistência detectada na batalha.');
  const notice_html =
    `<font color="#FF6666">[Sistema] Batalha encerrada (${secure_text(reason_code)}): ${safe_reason}</font><BR>`;

  if (offender && offender.socket && !offender.socket.destroyed) {
    // Envia /system/afinou: em nome do oponente para o cliente Flash sair da tela de batalha e ver o aviso no lobby
    const offender_afinou = build_room_action(opponent ? opponent.username : 'Sistema', roomID, '/system/afinou:');
    if (offender_afinou) send(ctx, offender.socket, offender_afinou);
    const offender_xml = build_room_action('Sistema', roomID, notice_html);
    if (offender_xml) send(ctx, offender.socket, offender_xml);
  }

  if (opponent && opponent.socket && !opponent.socket.destroyed) {
    // Envia /system/afinou: em nome do infrator para o cliente Flash do oponente sair da tela de batalha
    const afinou_xml = build_room_action(offender ? offender.username : 'Sistema', roomID, '/system/afinou:');
    if (afinou_xml) send(ctx, opponent.socket, afinou_xml);
    const opponent_xml = build_room_action('Sistema', roomID, notice_html);
    if (opponent_xml) send(ctx, opponent.socket, opponent_xml);
  }

  if (battle && ctx.recorder) {
    ctx.recorder.finish_battle(battle.id, {
      reason: reason_code,
      winner: null,
      rounds,
    });
  }

  ctx.logger.warn(
    `[${roomID}] Batalha #${battle ? battle.id : '?'} abortada (${reason_code}) envolvendo ${offender ? ctx.logger.format_user(offender) : '?'}: ${reason_text}`
  );
  return ABORTED_SENTINEL;
}

function disconnect_user(ctx, user) {
  if (!user) {
    return;
  }
  clear_identify_timer(user);
  if (user.motd_timer) {
    clearTimeout(user.motd_timer);
    user.motd_timer = null;
  }
  const active_battle = ctx.store.get_battle_for_user(user.clientID);
  const active_rounds = active_battle ? get_engine_rounds(ctx, active_battle.id) : null;
  if (active_battle && ctx.battle_engines) {
    ctx.battle_engines.delete(active_battle.id);
  }
  const removed = ctx.store.remove_user(user.clientID);
  if (!removed) {
    return;
  }

  if (removed.roomID) {
    broadcast_exit(ctx, removed.roomID, removed.user);
  }
  if (active_battle && ctx.recorder) {
    ctx.recorder.finish_battle(active_battle.id, {
      reason: 'disconnect',
      winner: removed.opponent ? removed.opponent.username : null,
      rounds: active_rounds,
    });
  }
  if (removed.opponent) {
    if (ctx.stats) {
      ctx.stats.record_win(removed.opponent, removed.user);
    }
    ctx.logger.info(
      `Batalha encerrada por desconexão: ${ctx.logger.format_user(removed.user)} saiu, liberando ${ctx.logger.format_user(removed.opponent)}`
    );
  }
  if (ctx.stats) {
    ctx.stats.remove_player(removed.user.username);
  }
}

function handle_login(ctx, xml, socket) {
  const node = xml['System.Login'] && xml['System.Login'][0];
  const msgID = node && node.$ && node.$.msgID;
  if (!msgID) {
    return build_exception(0);
  }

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

  if (!msgID) {
    return build_exception(0);
  }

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

  if (!msgID) {
    return build_exception(0);
  }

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
      if (room_user.clientID === user.clientID) {
        continue;
      }
      send(ctx, room_user.socket, entered_xml);
    }
  }

  const accepted_xml = build_room_enter_accepted(msgID, user, room_users);
  send(ctx, socket, accepted_xml);

  const is_bot = user.username.toUpperCase().startsWith('[BOT]');
  const should_send_motd = ctx.config.motd_enabled && !is_bot && !user.motd_sent;
  const should_prompt_identify =
    ctx.accounts && ctx.accounts.is_registered(user.username) && !user.authenticated && !user.identify_timer;

  if (should_send_motd) {
    user.motd_sent = true;
  }

  const send_welcome_messages = () => {
    user.motd_timer = null;
    if (!socket || socket.destroyed || user.roomID !== roomID) {
      return;
    }

    if (should_send_motd) {
      const motd_xml = build_room_action(user.username, roomID, build_motd(ctx, roomID));
      if (motd_xml) {
        ctx.logger.debug(`Enviando MOTD para ${ctx.logger.format_user(user)}`);
        send(ctx, socket, motd_xml);
      }
    }

    if (should_prompt_identify && !user.authenticated && !user.identify_timer) {
      const secs = Math.max(1, Math.round(ctx.config.identify_timeout_ms / 1000));
      const warn_xml = build_room_action(
        user.username,
        roomID,
        `<font color="#FFCC00">Este nick e registrado. Digite <font color="#FFFFFF">/identify &lt;senha&gt;</font> em ${secs}s ou voce sera desconectado.</font><BR>`
      );
      if (warn_xml) {
        send(ctx, socket, warn_xml);
      }
      user.identify_timer = setTimeout(() => {
        user.identify_timer = null;
        if (user.authenticated || !socket || socket.destroyed) {
          return;
        }
        ctx.logger.warn(`Timeout de /identify para ${ctx.logger.format_user(user)}; desconectando.`);
        const kick_xml = build_room_action(
          user.username,
          user.roomID || roomID,
          '<font color="#FF6666">Tempo esgotado para /identify. Desconectando...</font><BR>'
        );
        if (kick_xml) {
          send(ctx, socket, kick_xml);
        }
        socket.destroy();
      }, ctx.config.identify_timeout_ms);
      if (user.identify_timer.unref) {
        user.identify_timer.unref();
      }
    }
  };

  if (should_send_motd || should_prompt_identify) {
    const delay = ctx.config.motd_delay_ms ?? 300;
    if (delay <= 0) {
      send_welcome_messages();
    } else {
      user.motd_timer = setTimeout(send_welcome_messages, delay);
      if (user.motd_timer.unref) {
        user.motd_timer.unref();
      }
    }
  }

  return null;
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
  const ended = ctx.store.end_battle_for_user(user.clientID);
  const ended_rounds = ended ? get_engine_rounds(ctx, ended.battle.id) : null;
  if (ended && ctx.battle_engines) {
    ctx.battle_engines.delete(ended.battle.id);
  }
  if (ended && ctx.recorder) {
    ctx.recorder.finish_battle(ended.battle.id, {
      reason: 'room_exit',
      winner: ended.opponent ? ended.opponent.username : null,
      rounds: ended_rounds,
    });
  }
  if (ended && ended.opponent && ctx.stats) {
    ctx.stats.record_win(ended.opponent, user);
  }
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
      const ended = store.end_battle_for_user(user.clientID);
      const ended_rounds = ended ? get_engine_rounds(ctx, ended.battle.id) : null;
      if (ended && ctx.battle_engines) {
        ctx.battle_engines.delete(ended.battle.id);
      }
      if (ended && ctx.recorder) {
        ctx.recorder.finish_battle(ended.battle.id, {
          reason: 'afinou',
          winner: action.target.username,
          rounds: ended_rounds,
        });
      }
      if (ended && ctx.stats) {
        ctx.stats.record_win(action.target, user);
      }
    } else {
      store.remove_challenge(action.target.clientID, user.clientID);
    }
    logger.info(`[${user.roomID}] Desistiu: ${logger.format_user(user)} X ${logger.format_user(action.target)}`);
    return '/system/afinou:';
  }

  if (action.command === 'recado') {
    if (ctx.chat_history) {
      ctx.chat_history.record_recado({
        room_id: user.roomID,
        sender: user.username,
        target: action.target ? action.target.username : null,
        text: action.data,
        color: action.color,
      });
    }
    logger.info(`[${user.roomID}] Recado: ${logger.format_user(user)} para ${logger.format_user(action.target)}: ${action.data}`);
    return `/system/recado:${responses.recado(user, action.data, action.color)}`;
  }

  // sendchoices / sendmoves
  const battle = store.get_battle_for_user(user.clientID);
  const engine_entry = battle && ctx.battle_engines ? ctx.battle_engines.get(battle.id) : null;

  if (engine_entry) {
    const expected_team = battle.p1 === user.clientID ? 1 : 2;
    const opponent = action.target || store.get_opponent(user.clientID);

    if (action.command === 'sendchoices') {
      if (engine_entry.engine.has_choices(expected_team)) {
        logger.debug(`[${user.roomID}] Ignorando sendchoices duplicado de ${logger.format_user(user)}`);
        return ABORTED_SENTINEL;
      }
      const check = validate_choices(action.parameters, { expected_team, version: engine_entry.version });
      if (!check.ok) {
        const res = handle_authoritative_violation(ctx, battle, engine_entry, user, opponent, {
          command: 'sendchoices',
          code: check.code,
          reason: check.reason,
          severity: check.severity || 'hard',
          xml: action.parameters,
        });
        if (res === ABORTED_SENTINEL) return res;
      } else {
        engine_entry.engine.set_choices(expected_team, check.data);
      }
    } else if (action.command === 'sendmoves') {
      if (!engine_entry.engine.initialized) {
        const res = handle_authoritative_violation(ctx, battle, engine_entry, user, opponent, {
          command: 'sendmoves',
          code: 'moves_before_choices',
          reason: 'Jogada enviada antes das escolhas de ambos os jogadores.',
          severity: 'hard',
          xml: action.parameters,
        });
        if (res === ABORTED_SENTINEL) return res;
      } else if (engine_entry.engine.has_pending_moves(expected_team)) {
        logger.debug(`[${user.roomID}] Ignorando sendmoves duplicado no mesmo turno de ${logger.format_user(user)}`);
        return ABORTED_SENTINEL;
      } else {
        const check = validate_moves(action.parameters, {
          expected_team,
          engine: engine_entry.engine,
          version: engine_entry.version,
        });
        if (!check.ok) {
          const res = handle_authoritative_violation(ctx, battle, engine_entry, user, opponent, {
            command: 'sendmoves',
            code: check.code,
            reason: check.reason,
            severity: check.severity || 'hard',
            xml: action.parameters,
          });
          if (res === ABORTED_SENTINEL) return res;
          // Em modo balanced (soft) ou audit, re-parseia sem estado do engine para manter o BattleEngine sincronizado
          const fallback = validate_moves(action.parameters, {
            expected_team,
            engine: null,
            version: engine_entry.version,
          });
          if (fallback.ok && engine_entry.engine.submit_moves(expected_team, fallback.data)) {
            engine_entry.engine.resolve_pending_turn();
          }
        } else if (engine_entry.engine.submit_moves(expected_team, check.data)) {
          engine_entry.engine.resolve_pending_turn();
        }
      }
    }
  }

  if (battle && ctx.recorder) {
    if (action.command === 'sendchoices') {
      ctx.recorder.record_choices(battle.id, user.username, action.parameters);
    } else if (action.command === 'sendmoves') {
      ctx.recorder.record_moves(battle.id, user.username, action.parameters);
    }
  }
  return `/system/${action.command}:${action.parameters}`;
}

function interpret_privmsg(ctx, action) {
  const { user } = action;
  const { store, logger } = ctx;

  if (action.data === 'accepted') {
    const battle = store.start_battle(action.target.clientID, user.clientID);
    const engine_version = get_room_engine_version(user.roomID);
    if (battle && ctx.battle_engines && ctx.config.authoritative_battle !== false && engine_version) {
      ctx.battle_engines.set(battle.id, {
        engine: new BattleEngine({ version: engine_version }),
        version: engine_version,
        p1_id: battle.p1,
        p2_id: battle.p2,
        room_id: user.roomID,
      });
    }
    if (battle && ctx.recorder) {
      ctx.recorder.start_battle(battle, action.target, user, user.roomID);
    }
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
    const battle = store.get_battle_for_user(user.clientID);
    const engine_entry = battle && ctx.battle_engines ? ctx.battle_engines.get(battle.id) : null;
    if (engine_entry) {
      const expected_outcome = battle.p1 === user.clientID ? 'team1' : 'team2';
      if (engine_entry.engine.outcome !== expected_outcome) {
        const winner_team = battle.p1 === user.clientID ? 1 : 2;
        const severity = classify_result_mismatch_severity(engine_entry.engine, 'battle_won', winner_team);
        const res = handle_authoritative_violation(ctx, battle, engine_entry, user, action.opponent, {
          command: 'battle_won',
          code: 'result_mismatch',
          severity,
          reason: `Resultado de vitória reportado por ${user.username} diverge do estado autoritativo do servidor (esperado: ${engine_entry.engine.outcome || 'em andamento'}).`,
        });
        if (res === ABORTED_SENTINEL) return res;
      }
      ctx.battle_engines.delete(battle.id);
    }
    const ended = store.end_battle_for_user(user.clientID);
    if (ended && ctx.recorder) {
      ctx.recorder.finish_battle(ended.battle.id, {
        reason: 'battle_won',
        winner: user.username,
        rounds: action.rounds,
      });
    }
    if (ended && ctx.stats) {
      ctx.stats.record_win(user, action.opponent);
    }
    logger.info(`[${user.roomID}] Broadcast: ${logger.format_user(user)} derrotou ${logger.format_user(action.opponent)} (${action.rounds} rounds)`);
    return responses.battle_won(user, action.opponent, action.rounds);
  }

  if (action.data === 'battle_draw') {
    const battle = store.get_battle_for_user(user.clientID);
    const engine_entry = battle && ctx.battle_engines ? ctx.battle_engines.get(battle.id) : null;
    if (engine_entry) {
      if (engine_entry.engine.outcome !== 'draw') {
        const severity = classify_result_mismatch_severity(engine_entry.engine, 'battle_draw', null);
        const res = handle_authoritative_violation(ctx, battle, engine_entry, user, action.opponent, {
          command: 'battle_draw',
          code: 'result_mismatch',
          severity,
          reason: `Resultado de empate reportado por ${user.username} diverge do estado autoritativo do servidor (esperado: ${engine_entry.engine.outcome || 'em andamento'}).`,
        });
        if (res === ABORTED_SENTINEL) return res;
      }
      ctx.battle_engines.delete(battle.id);
    }
    const ended = store.end_battle_for_user(user.clientID);
    if (ended && ctx.recorder) {
      ctx.recorder.finish_battle(ended.battle.id, {
        reason: 'battle_draw',
        winner: null,
        rounds: action.rounds,
      });
    }
    if (ended && ctx.stats) {
      ctx.stats.record_draw(user, action.opponent);
    }
    logger.info(`[${user.roomID}] Broadcast: ${logger.format_user(user)} e ${logger.format_user(action.opponent)} empataram (${action.rounds} rounds)`);
    return responses.battle_draw(user, action.opponent, action.rounds);
  }

  if (action.data === 'backtochat') {
    const ended = store.end_battle_for_user(user.clientID);
    if (ended) {
      const engine_entry = ctx.battle_engines ? ctx.battle_engines.get(ended.battle.id) : null;
      if (ctx.battle_engines) {
        ctx.battle_engines.delete(ended.battle.id);
      }
      const engine = engine_entry && engine_entry.engine;
      const engine_rounds = engine && Number.isInteger(engine.round) && engine.round > 0 ? engine.round : null;
      const outcome = engine && engine.outcome ? engine.outcome : null;

      let reason = 'backtochat';
      let winner_user = null;
      let loser_user = null;

      if (outcome === 'draw') {
        reason = 'battle_draw';
      } else if (outcome === 'team1' || outcome === 'team2') {
        const winner_id = outcome === 'team1' ? ended.battle.p1 : ended.battle.p2;
        const loser_id = outcome === 'team1' ? ended.battle.p2 : ended.battle.p1;
        winner_user = winner_id === user.clientID ? user : (ended.opponent || store.get_user_by_id(winner_id));
        loser_user = loser_id === user.clientID ? user : (ended.opponent || store.get_user_by_id(loser_id));
        reason = 'battle_won';
      } else if (ended.opponent) {
        // Jogador voltou para a sala com batalha ativa sem broadcast final: oponente vence.
        winner_user = ended.opponent;
        loser_user = user;
      }

      if (ctx.recorder) {
        ctx.recorder.finish_battle(ended.battle.id, {
          reason,
          winner: winner_user ? winner_user.username : null,
          rounds: engine_rounds,
        });
      }
      if (ctx.stats) {
        if (reason === 'battle_draw' && ended.opponent) {
          ctx.stats.record_draw(user, ended.opponent);
        } else if (winner_user && loser_user) {
          ctx.stats.record_win(winner_user, loser_user);
        }
      }
    }
    logger.info(`[${user.roomID}] Broadcast: ${logger.format_user(user)} voltou para a sala.`);
    return responses.backtochat(user);
  }

  return null;
}

function interpret_action(ctx, action) {
  if (action.kind === 'command') {
    return interpret_command(ctx, action);
  }
  if (action.kind === 'privmsg') {
    return interpret_privmsg(ctx, action);
  }
  if (action.kind === 'broadcast') {
    return interpret_broadcast(ctx, action);
  }

  if (action.kind === 'chat') {
    if (ctx.chat_history) {
      ctx.chat_history.record_chat({
        room_id: action.user.roomID,
        sender: action.user.username,
        text: action.data,
      });
    }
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

  // Comandos de chat iniciados por "/"
  if (action.kind === 'chat' && action.data.startsWith('/')) {
    const cmd_res = handle_chat_command(ctx, user, room_users, action.data);
    if (cmd_res) {
      ctx.logger.info(`[${user.roomID}] Comando de ${ctx.logger.format_user(user)}: ${mask_sensitive_command(action.data)}`);
      for (const item of cmd_res.messages) {
        const cmd_xml = build_room_action(user.username, roomID, item.text);
        if (!cmd_xml) {
          continue;
        }
        for (const target of item.targets) {
          send(ctx, target.socket, cmd_xml);
        }
      }
      if (cmd_res.kick_target && cmd_res.kick_target.socket && !cmd_res.kick_target.socket.destroyed) {
        cmd_res.kick_target.socket.destroy();
      }
      return null;
    }
  }

  const response_message = interpret_action(ctx, action);
  if (response_message === ABORTED_SENTINEL) {
    return null;
  }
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
    if ('policy-file-request' in xml_root) {
      return ctx.policy_xml;
    }
    if ('System.Login' in xml_root) {
      return handle_login(ctx, xml_root, socket);
    }
    if ('System.Logout' in xml_root) {
      return handle_logout(ctx, xml_root, socket);
    }
    if ('System.Heartbeat' in xml_root) {
      return handle_heartbeat(ctx, socket);
    }
    if ('Room.Enter' in xml_root) {
      return handle_room_enter(ctx, xml_root, socket);
    }
    if ('Room.Exit' in xml_root) {
      return handle_room_exit(ctx, xml_root, socket);
    }
    if ('Room.Action' in xml_root) {
      return handle_room_action(ctx, xml_root, socket);
    }
    return build_exception(0);
  } catch (err) {
    ctx.logger.error('Erro inesperado ao processar requisição:', err.message);
    return build_exception(0);
  }
}

function create_router(ctx) {
  const router_ctx = {
    ...ctx,
    battle_engines: ctx.battle_engines || new Map(),
  };
  return {
    route: (xml_root, socket) => route_message(router_ctx, xml_root, socket),
    disconnect_user: (user) => disconnect_user(router_ctx, user),
    battle_engines: router_ctx.battle_engines,
  };
}

module.exports = { create_router };
