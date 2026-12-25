'use strict';

const crypto = require('node:crypto');
const { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH } = require('./services/accounts.js');
const { secure_text } = require('../shared/tools.js');

const SENSITIVE_COMMANDS = new Set(['register', 'identify', 'login', 'ghost']);

function allow_auth_attempt(ctx, user, target_username) {
  if (!ctx.moderation || typeof ctx.moderation.allow_auth !== 'function') {
    return true;
  }
  const sock = user && user.socket;
  if (sock && !ctx.moderation.allow_auth(sock)) {
    return false;
  }
  const ip = sock && sock.remoteAddress;
  const is_proxy = ip && typeof ctx.moderation.is_trusted_proxy === 'function'
    ? ctx.moderation.is_trusted_proxy(ip)
    : false;
  if (ip && !is_proxy && !ctx.moderation.allow_auth(`ip:${ip}`)) {
    return false;
  }
  if (target_username && !ctx.moderation.allow_auth(`acct:${String(target_username).toLowerCase()}`)) {
    return false;
  }
  return true;
}

function allow_register_attempt(ctx, user) {
  if (!ctx.moderation || typeof ctx.moderation.allow_register !== 'function') {
    return true;
  }
  const sock = user && user.socket;
  if (sock && !ctx.moderation.allow_register(sock)) {
    return false;
  }
  const ip = sock && sock.remoteAddress;
  const is_proxy = ip && typeof ctx.moderation.is_trusted_proxy === 'function'
    ? ctx.moderation.is_trusted_proxy(ip)
    : false;
  if (ip && !is_proxy && !ctx.moderation.allow_register(`ip:${ip}`)) {
    return false;
  }
  if (typeof ctx.moderation.allow_global_register === 'function' && !ctx.moderation.allow_global_register()) {
    return false;
  }
  return true;
}

function mask_sensitive_command(safe_text) {
  if (typeof safe_text !== 'string' || !safe_text.startsWith('/')) {
    return safe_text;
  }
  const trimmed = safe_text.trim();
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].slice(1).toLowerCase();
  if (!SENSITIVE_COMMANDS.has(cmd)) {
    return safe_text;
  }
  if (cmd === 'ghost' && parts.length >= 2) {
    return `${parts[0]} ${parts[1]} ***`;
  }
  return `${parts[0]} ***`;
}

function format_duration(ms) {
  const total_s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total_s / 3600);
  const m = Math.floor((total_s % 3600) / 60);
  const s = total_s % 60;
  if (h > 0) {
    return `${h}h ${m}m`;
  }
  if (m > 0) {
    return `${m}m ${s}s`;
  }
  return `${s}s`;
}

function is_bot_name(username) {
  return typeof username === 'string' && username.toUpperCase().startsWith('[BOT]');
}

function clear_identify_timer(user) {
  if (user && user.identify_timer) {
    clearTimeout(user.identify_timer);
    user.identify_timer = null;
  }
}

function build_motd(ctx, room_id) {
  const room_users = ctx.store.get_room_users(room_id);
  const bots_count = room_users.filter((u) => is_bot_name(u.username)).length;
  const humans_count = room_users.length - bots_count;
  const battles_count = ctx.store.battles.size;

  const lines = [
    '<font color="#00CCFF">====================================</font><BR>',
    '<font color="#FFFF00" size="13"><b>            THORVARIUM 2</b></font><BR>',
    '<font color="#00CCFF">====================================</font><BR>',
    `<font color="#CCCCCC">Pilotos na sala: <font color="#FFFFFF">${humans_count}</font> humano(s) | <font color="#FFFFFF">${bots_count}</font> bot(s) | Em batalha: <font color="#FFFFFF">${battles_count}</font></font><BR>`,
  ];

  if (ctx.config.motd_text) {
    lines.push(`<font color="#33FF00">${secure_text(ctx.config.motd_text)}</font><BR>`);
  }

  lines.push(
    '<font color="#999999">Clique num piloto ao lado para desafiar. Digite <font color="#FFFF00">/help</font> para comandos.</font><BR>'
  );
  return lines.join('');
}

function build_help() {
  return [
    '<font color="#00CCFF"><b>--- Comandos do Chat ---</b></font><BR>',
    '<font color="#FFFF00">/help</font><font color="#CCCCCC"> - Mostra esta lista</font><BR>',
    '<font color="#FFFF00">/motd</font><font color="#CCCCCC"> - Exibe o banner da sala</font><BR>',
    '<font color="#FFFF00">/me &lt;acao&gt;</font><font color="#CCCCCC"> - Envia acao em 3a pessoa na sala</font><BR>',
    '<font color="#FFFF00">/w &lt;nick&gt; &lt;msg&gt;</font><font color="#CCCCCC"> - Mensagem privada (sussurro)</font><BR>',
    '<font color="#FFFF00">/who</font><font color="#CCCCCC"> - Lista pilotos online e batalhas ativas</font><BR>',
    '<font color="#FFFF00">/whois [nick]</font><font color="#CCCCCC"> - Informacoes e estatisticas de um piloto</font><BR>',
    '<font color="#FFFF00">/rank</font><font color="#CCCCCC"> - Top 5 pilotos do servidor</font><BR>',
    '<font color="#FFFF00">/roll [N]</font><font color="#CCCCCC"> - Rola um dado (1 a N, padrao 100)</font><BR>',
    '<font color="#FFFF00">/register &lt;senha&gt;</font><font color="#CCCCCC"> - Registra seu nick (salva stats)</font><BR>',
    '<font color="#FFFF00">/identify &lt;senha&gt;</font><font color="#CCCCCC"> - Autentica seu nick registrado</font><BR>',
    '<font color="#FFFF00">/ghost &lt;nick&gt; &lt;senha&gt;</font><font color="#CCCCCC"> - Desconecta quem estiver usando seu nick</font><BR>',
  ].join('');
}

// Retorna null se não for comando (não começa com '/'), ou:
// { messages: Array<{ targets: User[], text: string }>, kick_target?: User }
function handle_chat_command(ctx, user, room_users, safe_text) {
  if (typeof safe_text !== 'string' || !safe_text.startsWith('/')) {
    return null;
  }

  const trimmed = safe_text.trim();
  const space_idx = trimmed.indexOf(' ');
  const cmd = (space_idx === -1 ? trimmed.slice(1) : trimmed.slice(1, space_idx)).toLowerCase();
  const arg_str = space_idx === -1 ? '' : trimmed.slice(space_idx + 1).trim();

  if (cmd === 'help' || cmd === 'ajuda') {
    return { messages: [{ targets: [user], text: build_help() }] };
  }

  if (cmd === 'motd') {
    return { messages: [{ targets: [user], text: build_motd(ctx, user.roomID) }] };
  }

  if (cmd === 'register') {
    if (!ctx.accounts) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Sistema de registro indisponivel.</font><BR>' }],
      };
    }
    if (is_bot_name(user.username)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Nicks de bot nao podem ser registrados.</font><BR>' }],
      };
    }
    if (!arg_str || /\s/.test(arg_str)) {
      return {
        messages: [{
          targets: [user],
          text: `<font color="#FF6666">Uso: /register &lt;senha&gt; (${MIN_PASSWORD_LENGTH} a ${MAX_PASSWORD_LENGTH} caracteres, sem espacos)</font><BR>`,
        }],
      };
    }
    if (ctx.accounts.is_registered(user.username)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Este nick ja esta registrado. Use /identify &lt;senha&gt;.</font><BR>' }],
      };
    }
    if (!allow_register_attempt(ctx, user)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Muitos registros recentes. Aguarde antes de registrar outro nick.</font><BR>' }],
      };
    }

    const session_stats = ctx.stats ? ctx.stats.consume_session_stats(user.username) : null;
    const res = ctx.accounts.register(user.username, arg_str, session_stats);
    if (!res.ok) {
      return {
        messages: [{
          targets: [user],
          text: `<font color="#FF6666">Senha invalida. Use entre ${MIN_PASSWORD_LENGTH} e ${MAX_PASSWORD_LENGTH} caracteres.</font><BR>`,
        }],
      };
    }

    user.authenticated = true;
    clear_identify_timer(user);
    return {
      messages: [{
        targets: [user],
        text: `<font color="#33FF00">Nick "${user.username}" registrado com sucesso! Seus stats agora sao persistentes.</font><BR>`,
      }],
    };
  }

  if (cmd === 'identify' || cmd === 'login') {
    if (!ctx.accounts) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Sistema de registro indisponivel.</font><BR>' }],
      };
    }
    if (!ctx.accounts.is_registered(user.username)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Este nick nao esta registrado. Use /register &lt;senha&gt;.</font><BR>' }],
      };
    }
    if (user.authenticated) {
      return {
        messages: [{ targets: [user], text: '<font color="#33FF00">Voce ja esta autenticado.</font><BR>' }],
      };
    }
    if (!arg_str) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Uso: /identify &lt;senha&gt;</font><BR>' }],
      };
    }
    if (!allow_auth_attempt(ctx, user, user.username)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Muitas tentativas de autenticacao. Aguarde um minuto.</font><BR>' }],
      };
    }
    if (!ctx.accounts.verify(user.username, arg_str)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Senha incorreta.</font><BR>' }],
      };
    }

    user.authenticated = true;
    clear_identify_timer(user);
    return {
      messages: [{
        targets: [user],
        text: `<font color="#33FF00">Autenticado como ${user.username}! Bom jogo.</font><BR>`,
      }],
    };
  }

  if (cmd === 'ghost') {
    if (!ctx.accounts) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Sistema de registro indisponivel.</font><BR>' }],
      };
    }
    const sp = arg_str.indexOf(' ');
    if (sp === -1) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Uso: /ghost &lt;nick&gt; &lt;senha&gt;</font><BR>' }],
      };
    }
    const target_name = arg_str.slice(0, sp).trim();
    const password = arg_str.slice(sp + 1).trim();
    if (!target_name || !password) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Uso: /ghost &lt;nick&gt; &lt;senha&gt;</font><BR>' }],
      };
    }
    if (!allow_auth_attempt(ctx, user, target_name)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Muitas tentativas de autenticacao. Aguarde um minuto.</font><BR>' }],
      };
    }
    if (!ctx.accounts.is_registered(target_name) || !ctx.accounts.verify(target_name, password)) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Nick nao registrado ou senha incorreta.</font><BR>' }],
      };
    }

    const target = ctx.store.get_user_by_username(target_name);
    if (!target) {
      return {
        messages: [{ targets: [user], text: `<font color="#CCCCCC">Ninguem esta usando "${target_name}" no momento. Voce ja pode entrar com ele.</font><BR>` }],
      };
    }
    if (target.clientID === user.clientID) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Voce ja esta conectado com esse nick.</font><BR>' }],
      };
    }

    return {
      messages: [
        {
          targets: [target],
          text: '<font color="#FF6666">Este nick foi reivindicado pelo dono via /ghost. Desconectando...</font><BR>',
        },
        {
          targets: [user],
          text: `<font color="#33FF00">Sessao anterior de "${target.username}" desconectada. Voce ja pode reconectar com seu nick.</font><BR>`,
        },
      ],
      kick_target: target,
    };
  }

  if (cmd === 'me') {
    if (!arg_str) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Uso: /me &lt;acao&gt;</font><BR>' }],
      };
    }
    return {
      messages: [{
        targets: room_users,
        text: `<font color="#66CCFF"><i>* ${user.username} ${arg_str}</i></font><BR>`,
      }],
    };
  }

  if (cmd === 'w' || cmd === 'msg' || cmd === 'pm') {
    const sp = arg_str.indexOf(' ');
    if (sp === -1) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Uso: /w &lt;nick&gt; &lt;mensagem&gt;</font><BR>' }],
      };
    }
    const target_name = arg_str.slice(0, sp).trim();
    const body = arg_str.slice(sp + 1).trim();
    if (!target_name || !body) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Uso: /w &lt;nick&gt; &lt;mensagem&gt;</font><BR>' }],
      };
    }

    const target = ctx.store.get_user_by_username(target_name);
    if (!target || target.roomID !== user.roomID) {
      return {
        messages: [{ targets: [user], text: `<font color="#FF6666">Piloto "${target_name}" nao encontrado na sala.</font><BR>` }],
      };
    }
    if (target.clientID === user.clientID) {
      return {
        messages: [{ targets: [user], text: '<font color="#FF6666">Voce nao pode mandar sussurro para si mesmo.</font><BR>' }],
      };
    }

    return {
      messages: [
        {
          targets: [target],
          text: `<font color="#FF66FF">[PM de ${user.username}] ${body}</font><BR>`,
        },
        {
          targets: [user],
          text: `<font color="#CC66CC">[PM para ${target.username}] ${body}</font><BR>`,
        },
      ],
    };
  }

  if (cmd === 'who' || cmd === 'online') {
    const bots = room_users.filter((u) => is_bot_name(u.username)).length;
    const humans = room_users.length - bots;
    const lines = [
      `<font color="#00CCFF"><b>--- Sala ${user.roomID} (${room_users.length} online: ${humans} humano(s), ${bots} bot(s)) ---</b></font><BR>`,
    ];

    if (ctx.store.battles.size === 0) {
      lines.push('<font color="#999999">Nenhuma batalha em andamento no momento.</font><BR>');
    } else {
      lines.push(`<font color="#FFFF00">Batalhas ativas (${ctx.store.battles.size}):</font><BR>`);
      for (const b of ctx.store.battles.values()) {
        const p1 = ctx.store.get_user_by_id(b.p1);
        const p2 = ctx.store.get_user_by_id(b.p2);
        if (p1 && p2) {
          lines.push(`<font color="#CCCCCC"> - ${p1.username} X ${p2.username} (${format_duration(Date.now() - b.started_at)})</font><BR>`);
        }
      }
    }
    return { messages: [{ targets: [user], text: lines.join('') }] };
  }

  if (cmd === 'whois') {
    const target_name = arg_str || user.username;
    const target = ctx.store.get_user_by_username(target_name);
    const is_reg = ctx.accounts ? ctx.accounts.is_registered(target_name) : false;

    if (!target && !is_reg) {
      return {
        messages: [{ targets: [user], text: `<font color="#FF6666">Piloto "${target_name}" nao esta online.</font><BR>` }],
      };
    }

    const st = ctx.stats ? ctx.stats.get_player(target ? target.username : target_name) : null;
    let display_name = target_name;
    if (target) {
      display_name = target.username;
    } else if (st) {
      display_name = st.username;
    }

    let tipo = 'Piloto';
    if (is_bot_name(display_name)) {
      tipo = 'Bot';
    } else if (is_reg) {
      tipo = 'Piloto (Registrado)';
    }
    const lines = [`<font color="#00CCFF"><b>--- WHOIS: ${display_name} ---</b></font><BR>`];

    if (target) {
      const opponent = ctx.store.get_opponent(target.clientID);
      const status = opponent ? `Em batalha contra ${opponent.username}` : `Na sala ${target.roomID || '-'}`;
      const uptime = format_duration(Date.now() - target.connected_at);
      lines.push(`<font color="#CCCCCC">Tipo: <font color="#FFFFFF">${tipo}</font> | Online ha: <font color="#FFFFFF">${uptime}</font></font><BR>`);
      lines.push(`<font color="#CCCCCC">Status: <font color="#33FF00">${status}</font></font><BR>`);
    } else {
      lines.push(`<font color="#CCCCCC">Tipo: <font color="#FFFFFF">${tipo}</font></font><BR>`);
      lines.push('<font color="#CCCCCC">Status: <font color="#999999">Offline</font></font><BR>');
    }

    if (st) {
      lines.push(
        `<font color="#CCCCCC">Partidas: <font color="#FFFFFF">${st.games}</font> (${st.wins}V / ${st.losses}D / ${st.draws}E - ${st.winrate}%)</font><BR>`
      );
      lines.push(
        `<font color="#CCCCCC">Sequencia atual: <font color="#33FF00">${st.streak}</font> | Melhor sequencia: <font color="#33FF00">${st.best_streak}</font></font><BR>`
      );
    }

    return { messages: [{ targets: [user], text: lines.join('') }] };
  }

  if (cmd === 'rank' || cmd === 'top') {
    const top = ctx.stats ? ctx.stats.get_top(5) : [];
    if (top.length === 0) {
      return {
        messages: [{ targets: [user], text: '<font color="#999999">Nenhuma partida registrada no ranking ainda.</font><BR>' }],
      };
    }
    const lines = ['<font color="#00CCFF"><b>--- Top 5 Pilotos ---</b></font><BR>'];
    top.forEach((p, idx) => {
      lines.push(
        `<font color="#FFFF00">${idx + 1}.</font> <font color="#FFFFFF">${p.username}</font> <font color="#CCCCCC">- ${p.wins}V / ${p.losses}D / ${p.draws}E (${p.winrate}%)</font><BR>`
      );
    });
    return { messages: [{ targets: [user], text: lines.join('') }] };
  }

  if (cmd === 'roll' || cmd === 'dado') {
    let sides = 100;
    if (arg_str) {
      const parsed = Number.parseInt(arg_str, 10);
      if (!Number.isInteger(parsed) || parsed < 2 || parsed > 1000) {
        return {
          messages: [{ targets: [user], text: '<font color="#FF6666">Uso: /roll [2..1000] (padrao 100)</font><BR>' }],
        };
      }
      sides = parsed;
    }
    const value = crypto.randomInt(1, sides + 1);
    return {
      messages: [{
        targets: room_users,
        text: `<font color="#FFCC00">* ${user.username} rolou 1d${sides} e tirou <b>${value}</b>!</font><BR>`,
      }],
    };
  }

  return {
    messages: [{
      targets: [user],
      text: `<font color="#FF6666">Comando desconhecido: /${cmd}. Digite /help para ver os comandos.</font><BR>`,
    }],
  };
}

module.exports = {
  build_motd,
  build_help,
  handle_chat_command,
  mask_sensitive_command,
  clear_identify_timer,
};
