'use strict';

// Estatísticas híbridas:
// - Nicks registrados e autenticados (/register + /identify): salvos no AccountsService (persistentes)
// - Nicks não registrados: apenas na sessão atual em memória (limpos ao desconectar)
// - Nicks registrados ainda não autenticados: protegidos (não alteram o histórico do dono)
function create_stats_service({ accounts = null } = {}) {
  // lower_username -> { username, wins, losses, draws, streak, best_streak }
  const session_entries = new Map();

  function ensure_session(username) {
    const key = username.toLowerCase();
    let rec = session_entries.get(key);
    if (!rec) {
      rec = {
        username,
        wins: 0,
        losses: 0,
        draws: 0,
        streak: 0,
        best_streak: 0,
      };
      session_entries.set(key, rec);
    } else {
      rec.username = username;
    }
    return rec;
  }

  function can_record_for(user_or_name) {
    let username = '';
    if (typeof user_or_name === 'string') {
      username = user_or_name;
    } else if (user_or_name && user_or_name.username) {
      username = user_or_name.username;
    }
    if (!username) {
      return { allowed: false, persistent: false, username: '' };
    }

    const registered = accounts ? accounts.is_registered(username) : false;
    if (!registered) {
      return { allowed: true, persistent: false, username };
    }

    const authenticated = typeof user_or_name === 'object'
      ? Boolean(user_or_name.authenticated)
      : true;
    return { allowed: authenticated, persistent: true, username };
  }

  function apply_win(info) {
    if (!info.allowed) {
      return;
    }
    const update = (st) => {
      st.wins += 1;
      st.streak += 1;
      if (st.streak > st.best_streak) {
        st.best_streak = st.streak;
      }
    };
    if (info.persistent) {
      accounts.update_stats(info.username, update);
    } else {
      update(ensure_session(info.username));
    }
  }

  function apply_loss(info) {
    if (!info.allowed) {
      return;
    }
    const update = (st) => {
      st.losses += 1;
      st.streak = 0;
    };
    if (info.persistent) {
      accounts.update_stats(info.username, update);
    } else {
      update(ensure_session(info.username));
    }
  }

  function apply_draw(info) {
    if (!info.allowed) {
      return;
    }
    const update = (st) => {
      st.draws += 1;
    };
    if (info.persistent) {
      accounts.update_stats(info.username, update);
    } else {
      update(ensure_session(info.username));
    }
  }

  function record_win(winner, loser) {
    const w = can_record_for(winner);
    const l = can_record_for(loser);
    if (!w.username || !l.username || w.username.toLowerCase() === l.username.toLowerCase()) {
      return;
    }
    apply_win(w);
    apply_loss(l);
  }

  function record_draw(p1, p2) {
    const a = can_record_for(p1);
    const b = can_record_for(p2);
    if (!a.username || !b.username || a.username.toLowerCase() === b.username.toLowerCase()) {
      return;
    }
    apply_draw(a);
    apply_draw(b);
  }

  function consume_session_stats(username) {
    if (!username) {
      return null;
    }
    const key = username.toLowerCase();
    const rec = session_entries.get(key) || null;
    session_entries.delete(key);
    return rec;
  }

  function remove_player(username) {
    if (!username) {
      return;
    }
    session_entries.delete(username.toLowerCase());
  }

  function enrich(rec, username, registered) {
    const base = rec || {
      username,
      wins: 0,
      losses: 0,
      draws: 0,
      streak: 0,
      best_streak: 0,
    };
    const games = base.wins + base.losses + base.draws;
    const winrate = games > 0 ? Math.round((base.wins / games) * 100) : 0;
    return {
      ...base,
      games,
      winrate,
      registered,
    };
  }

  function get_player(username) {
    if (!username) {
      return null;
    }
    if (accounts && accounts.is_registered(username)) {
      return enrich(accounts.get_stats(username), username, true);
    }
    const rec = session_entries.get(username.toLowerCase());
    return enrich(rec, username, false);
  }

  function get_top(limit = 5) {
    const combined = new Map();

    if (accounts) {
      for (const rec of accounts.list_stats()) {
        combined.set(rec.username.toLowerCase(), enrich(rec, rec.username, true));
      }
    }
    for (const [key, rec] of session_entries.entries()) {
      if (!combined.has(key)) {
        combined.set(key, enrich(rec, rec.username, false));
      }
    }

    return Array.from(combined.values())
      .filter((r) => r.games > 0)
      .sort((a, b) => b.wins - a.wins || b.winrate - a.winrate || a.losses - b.losses)
      .slice(0, limit);
  }

  return {
    record_win,
    record_draw,
    consume_session_stats,
    remove_player,
    get_player,
    get_top,
  };
}

module.exports = { create_stats_service };
