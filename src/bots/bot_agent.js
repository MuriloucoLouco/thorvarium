'use strict';

const { EventEmitter } = require('node:events');
const { FfdkClient } = require('./ffdk_client.js');
const {
  build_choices_xml,
  parse_choices_xml,
  build_moves_xml,
  parse_moves_xml,
  generate_black_hole_destinations,
} = require('./game_data.js');
const { BattleSim } = require('./battle_sim.js');
const { choose_loadout, plan_turn } = require('./ai.js');

const STATE = Object.freeze({
  CONNECTING: 'CONNECTING',
  IDLE: 'IDLE',
  WAITING_START: 'WAITING_START',
  CHOOSING: 'CHOOSING',
  IN_BATTLE: 'IN_BATTLE',
});

const CHAT_REPLIES = Object.freeze([
  'Estou pronto! Pode me desafiar quando quiser.',
  'Minha esquadra esta aquecendo os motores!',
  'Bora uma partida? Clica no meu nome e desafia!',
  'Sistemas online e torpedos carregados.',
]);

const BATTLE_OPENERS = Object.freeze([
  'Boa sorte, comandante!',
  'Que venca a melhor esquadra!',
  'Sensores travados. Vamos comecar!',
]);

const BATTLE_TAUNTS = Object.freeze([
  'Belo movimento, mas nao vai escapar!',
  'Ajustando mira dos torpedos...',
  'Cuidado com esse flanco!',
  'Essa batalha esta boa!',
]);

const BATTLE_KILL_LINES = Object.freeze([
  'Alvo neutralizado!',
  'Menos uma nave no radar!',
  'Impacto direto confirmado!',
]);

function pick(arr, rng) {
  return arr[Math.floor(rng() * arr.length)];
}

class BotAgent extends EventEmitter {
  constructor(options = {}) {
    super();
    this.username = options.username || 'ThorBot';
    this.difficulty = options.difficulty || 'medio';
    this.host = options.host || '127.0.0.1';
    this.port = options.port || 9000;
    this.room_id = options.room_id || 'Thorvarium2';
    this.quiet = Boolean(options.quiet);
    this.action_delay_ms = options.action_delay_ms ?? 400;
    this.turn_delay_ms = options.turn_delay_ms ?? this.action_delay_ms;
    // Modo reativo: quando true (padrão para equipe=2, i.e., quando um jogador desafia o bot),
    // o bot aguarda o /system/sendmoves: do oponente antes de responder, garantindo que o cliente
    // Flash/Ruffle já saiu da animação de turno e está em "aguardando jogada do inimigo..".
    this.wait_for_opponent_moves = options.wait_for_opponent_moves ?? null;
    this.end_grace_ms = options.end_grace_ms ?? 65000;
    this.start_timeout_ms = options.start_timeout_ms ?? 120000;
    this.chat_cooldown_ms = options.chat_cooldown_ms ?? 3500;
    this.max_rounds = options.max_rounds ?? 60;
    this.rng = options.rng || Math.random;
    this.logger = options.logger || null;
    this.chat_replies = Array.isArray(options.chat_replies) && options.chat_replies.length > 0
      ? options.chat_replies
      : CHAT_REPLIES;
    this.battle_openers = Array.isArray(options.battle_openers) && options.battle_openers.length > 0
      ? options.battle_openers
      : BATTLE_OPENERS;
    this.battle_taunts = Array.isArray(options.battle_taunts) && options.battle_taunts.length > 0
      ? options.battle_taunts
      : BATTLE_TAUNTS;
    this.battle_kill_lines = Array.isArray(options.battle_kill_lines) && options.battle_kill_lines.length > 0
      ? options.battle_kill_lines
      : BATTLE_KILL_LINES;

    this.state = STATE.CONNECTING;
    this.opponent = null;
    this.equipe = null;
    this.my_choices = null;
    this.enemy_choices = null;
    this.sim = null;
    this.my_moves = null;
    this.enemy_moves = null;
    this.pending_bh_dests = null;
    this.sim_outcome = null;
    this.end_grace_timer = null;
    this.last_chat_at = 0;
    this.timers = new Set();

    this.client = new FfdkClient({
      host: this.host,
      port: this.port,
      username: this.username,
      room_id: this.room_id,
      reconnect: options.reconnect !== false,
      reconnect_base_ms: options.reconnect_base_ms,
      reconnect_max_ms: options.reconnect_max_ms,
    });

    this._bind_client_events();
  }

  _log(msg) {
    if (this.logger) {
      this.logger(`[${this.username}/${this.difficulty}] ${msg}`);
    }
  }

  _schedule(fn, delay_ms = this.action_delay_ms) {
    if (delay_ms <= 0) {
      fn();
      return null;
    }
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, delay_ms);
    if (t.unref) {
      t.unref();
    }
    this.timers.add(t);
    return t;
  }

  _clear_timers() {
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers.clear();
  }

  _bind_client_events() {
    this.client.on('ready', (info) => {
      this._reset_battle_state();
      this.state = STATE.IDLE;
      this._log(`Online na sala ${info.room_id} (clientID=${info.client_id})`);
      this.emit('ready', info);
    });

    this.client.on('disconnected', () => {
      this._reset_battle_state();
      this.state = STATE.CONNECTING;
      this.emit('disconnected');
    });

    this.client.on('rejected', (info) => {
      this._log(`Rejeitado pelo servidor: ${info.reasonID} (${info.reason})`);
      this.emit('rejected', info);
    });

    this.client.on('protocol_exception', (attrs) => {
      this._log(`Exception do servidor: ${JSON.stringify(attrs)}`);
      this.emit('protocol_exception', attrs);
    });

    this.client.on('participant_exited', (name) => {
      if (this.opponent && name === this.opponent) {
        this._log(`Oponente ${name} saiu da sala; encerrando batalha.`);
        const was_in_battle = this.state === STATE.IN_BATTLE || this.state === STATE.CHOOSING;
        this._reset_battle_state();
        this.state = STATE.IDLE;
        if (was_in_battle) {
          this._send_back_to_chat();
        }
        this.emit('battle_aborted', { reason: 'opponent_exited', opponent: name });
      }
    });

    this.client.on('room_action', ({ sender, message }) => {
      if (!sender || sender === this.username) return;
      this._handle_room_action(sender, message);
    });
  }

  start() {
    this.client.connect();
  }

  stop() {
    this._clear_timers();
    this._reset_battle_state();
    this.client.close();
  }

  is_idle() {
    return this.state === STATE.IDLE;
  }

  get_participants() {
    return Array.from(this.client.participants);
  }

  // Permite iniciar um desafio ativamente (útil para Bot vs Bot e testes)
  challenge(target_username) {
    if (this.state !== STATE.IDLE || !target_username || target_username === this.username) {
      return false;
    }
    this.opponent = target_username;
    this.equipe = 1;
    this.state = STATE.WAITING_START;
    this.client.send_chat(`/system/desafio:${this.username}`, [target_username]);
    this._arm_start_timeout();
    return true;
  }

  _is_reactive() {
    if (this.wait_for_opponent_moves !== null) {
      return Boolean(this.wait_for_opponent_moves);
    }
    return this.equipe === 2;
  }

  _clear_end_grace_timer() {
    if (this.end_grace_timer) {
      clearTimeout(this.end_grace_timer);
      this.timers.delete(this.end_grace_timer);
      this.end_grace_timer = null;
    }
  }

  _reset_battle_state() {
    this._clear_timers();
    this.end_grace_timer = null;
    this.opponent = null;
    this.equipe = null;
    this.my_choices = null;
    this.enemy_choices = null;
    this.sim = null;
    this.my_moves = null;
    this.enemy_moves = null;
    this.pending_bh_dests = null;
    this.sim_outcome = null;
  }

  _arm_start_timeout() {
    if (this.start_timeout_ms <= 0) return;
    this._schedule(() => {
      if (this.state === STATE.WAITING_START) {
        this._log(`Timeout aguardando inicio da partida com ${this.opponent}.`);
        this._reset_battle_state();
        this.state = STATE.IDLE;
      }
    }, this.start_timeout_ms);
  }

  _send_accepted(challenger) {
    const msg = `<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">${this.username}</font> aceitou seu desafio. Clique <a href="asfunction:jogar,${this.username}"><u>aqui</u></a> para jogar.</font>\n`;
    this.client.send_chat(msg, [challenger]);
  }

  _send_playing(challenger) {
    if (!this.opponent) {
      return;
    }
    const msg = `<font color="#33ff00">O jogador <font size="12" color="#ffffff">${this.username}</font> est\xe1 numa batalha com <font size="12" color="#ffffff">${this.opponent}</font> e n\xe3o pode aceitar seu desafio.</font>\n`;
    this.client.send_chat(msg, [challenger]);
  }

  _send_back_to_chat() {
    const msg = `<font color="#ffffff" size="12">${this.username} voltou para a sala.</font>\n`;
    this.client.send_chat(msg);
  }

  _send_room_chat(text) {
    if (this.quiet) {
      return;
    }
    const now = Date.now();
    if (now - this.last_chat_at < this.chat_cooldown_ms) {
      return;
    }
    this.last_chat_at = now;
    const msg = `<font size="12" color="#ffffff">[${this.username}]</font><font color="#cccccc"> ${text}</font>\n`;
    this.client.send_chat(msg);
  }

  _send_recado(text) {
    if (this.quiet || !this.opponent || this.state !== STATE.IN_BATTLE) {
      return;
    }
    const now = Date.now();
    if (now - this.last_chat_at < this.chat_cooldown_ms) {
      return;
    }
    this.last_chat_at = now;
    const msg = `/system/recado:<font color="#0065FF">${this.username} - ${text}</font>\n\n`;
    this.client.send_chat(msg, [this.opponent]);
  }

  _handle_room_action(sender, message) {
    if (message.startsWith('/system/')) {
      const colon = message.indexOf(':');
      if (colon === -1) {
        return;
      }
      const cmd = message.slice(8, colon);
      const params = message.slice(colon + 1);

      if (cmd === 'desafio') {
        this._on_desafio(sender);
      } else if (cmd === 'gamestart') {
        this._on_gamestart(sender);
      } else if (cmd === 'sendchoices') {
        this._on_sendchoices(sender, params);
      } else if (cmd === 'sendmoves') {
        this._on_sendmoves(sender, params);
      } else if (cmd === 'afinou') {
        this._on_afinou(sender);
      } else if (cmd === 'recado') {
        this._on_recado(sender);
      }
      return;
    }

    // Se fomos nós que desafiamos e o alvo aceitou, iniciamos com /system/gamestart
    if (
      this.state === STATE.WAITING_START &&
      this.equipe === 1 &&
      sender === this.opponent &&
      message.includes('aceitou seu desafio.')
    ) {
      this._schedule(() => {
        if (this.state !== STATE.WAITING_START || this.opponent !== sender) return;
        this.client.send_chat(`/system/gamestart:${this.username}`, [sender]);
        this.client.send_chat(
          `<font color="#ffffff" size="12">Nova batalha! ${this.username} X ${sender}.</font>\n`
        );
        this._enter_choosing();
      });
      return;
    }

    // Se o oponente encerrou a batalha ou voltou para a sala (ex: cliente Flash/Ruffle real), sincroniza
    if (
      this.opponent &&
      sender === this.opponent &&
      (this.state === STATE.IN_BATTLE || this.state === STATE.CHOOSING) &&
      (message.includes('Batalha encerrada:') || message.includes('voltou para a sala.'))
    ) {
      const opp = this.opponent;
      const pending = this.sim_outcome;
      if (pending) {
        this._finish_battle(pending.outcome, pending.rounds, {
          skip_winner_broadcast: true,
        });
        return;
      }
      const rounds = this.sim ? this.sim.round : 1;
      this._log(`Oponente ${opp} encerrou a batalha; voltando para a sala.`);
      this._reset_battle_state();
      this.state = STATE.IDLE;
      this._send_back_to_chat();
      this.emit('battle_ended', { opponent: opp, outcome: 'opponent_ended', rounds, won: false });
      return;
    }

    // Mensagem normal de chat na sala: responde se mencionar o bot ou cumprimentar quando IDLE
    if (this.state === STATE.IDLE && message.includes(`[${sender}]`)) {
      const lower = message.toLowerCase();
      const mentioned = lower.includes(this.username.toLowerCase()) || /\bbot\b/.test(lower);
      if (mentioned) {
        this._schedule(() => {
          if (this.state === STATE.IDLE) {
            this._send_room_chat(pick(this.chat_replies, this.rng));
          }
        }, Math.max(this.action_delay_ms, 200));
      }
    }
  }

  _on_desafio(challenger) {
    if (this.state === STATE.IDLE) {
      this.opponent = challenger;
      this.equipe = 2;
      this.state = STATE.WAITING_START;
      this._log(`Aceitando desafio de ${challenger}`);
      this._schedule(() => {
        if (this.state === STATE.WAITING_START && this.opponent === challenger) {
          this._send_accepted(challenger);
          this._arm_start_timeout();
        }
      });
      return;
    }

    // Ocupado em batalha -> avisa o desafiante com privmsg "playing"
    if (this.opponent && challenger !== this.opponent) {
      this._log(`Ocupado contra ${this.opponent}, avisando ${challenger}`);
      this._send_playing(challenger);
    }
  }

  _on_gamestart(sender) {
    if (this.state === STATE.IDLE) {
      this.opponent = sender;
      this.equipe = 2;
    } else if (this.state !== STATE.WAITING_START || sender !== this.opponent) {
      return;
    }
    this._clear_timers();
    this._log(`Batalha iniciada contra ${sender} (equipe=${this.equipe})`);
    this._enter_choosing();
  }

  _enter_choosing() {
    this.state = STATE.CHOOSING;
    this.my_choices = choose_loadout(this.difficulty, this.equipe, this.rng);
    const xml = build_choices_xml(this.my_choices);

    this._schedule(() => {
      if (this.state !== STATE.CHOOSING || !this.opponent) return;
      this.client.send_chat(`/system/sendchoices:${xml}`, [this.opponent]);
      this._try_start_battle();
    });
  }

  _on_sendchoices(sender, params) {
    if (sender !== this.opponent) {
      return;
    }
    if (this.state !== STATE.CHOOSING && this.state !== STATE.WAITING_START) {
      return;
    }

    const parsed = parse_choices_xml(params);
    if (!parsed) {
      return;
    }
    this.enemy_choices = parsed;

    if (this.state === STATE.WAITING_START) {
      this._enter_choosing();
    } else {
      this._try_start_battle();
    }
  }

  _try_start_battle() {
    if (!this.my_choices || !this.enemy_choices || this.state !== STATE.CHOOSING) {
      return;
    }

    const team1_choices = this.equipe === 1 ? this.my_choices : this.enemy_choices;
    const team2_choices = this.equipe === 2 ? this.my_choices : this.enemy_choices;
    this.sim = new BattleSim({ team1_choices, team2_choices });
    this.state = STATE.IN_BATTLE;
    this.emit('battle_started', { opponent: this.opponent, equipe: this.equipe });

    this._send_recado(pick(this.battle_openers, this.rng));
    // No modo reativo (equipe=2), aguarda o oponente enviar /system/sendmoves: antes de responder.
    if (!this._is_reactive()) {
      this._schedule_next_turn(this.action_delay_ms);
    }
  }

  _schedule_next_turn(delay_ms = this.turn_delay_ms) {
    this._schedule(() => {
      if (this.state !== STATE.IN_BATTLE || !this.sim || !this.opponent) {
        return;
      }
      if (this.my_moves !== null) {
        return;
      }

      const moves = plan_turn(this.sim, this.equipe, this.difficulty, this.rng);
      const bh_dests =
        this.equipe === 1 && this.sim.scenario.cenario === 2
          ? generate_black_hole_destinations(this.rng)
          : null;

      this.my_moves = moves;
      if (bh_dests) {
        this.pending_bh_dests = bh_dests;
      }

      const xml = build_moves_xml({
        player: this.equipe,
        moves,
        black_hole_destinations: bh_dests,
      });
      this.client.send_chat(`/system/sendmoves:${xml}`, [this.opponent]);
      this._try_resolve_turn();
    }, delay_ms);
  }

  _resync_alive_ships_after_desync(enemy_moves) {
    if (!this.sim) return;
    // Se o cliente real ainda enviou jogadas após o BattleSim achar que acabou,
    // ressuscita com 100 HP as naves que ainda estão ativas no cliente para continuar respondendo.
    for (const m of enemy_moves) {
      const s = this.sim.ships.get(m.ship_id);
      if (s && !s.alive && (m.arma > 0 || Math.hypot(m.x - s.x, m.y - s.y) > 2)) {
        s.alive = true;
        s.hp = 100;
      }
    }
    const my_alive = this.sim.get_team_ships(this.equipe, true);
    if (my_alive.length === 0) {
      for (const s of this.sim.get_team_ships(this.equipe, false)) {
        s.alive = true;
        s.hp = 100;
      }
    }
  }

  _on_sendmoves(sender, params) {
    if (this.state !== STATE.IN_BATTLE || sender !== this.opponent) return;
    const parsed = parse_moves_xml(params);
    if (!parsed) return;

    // Se estávamos aguardando o cliente encerrar mas ele enviou outro turno (desync de HP no BattleSim),
    // cancela o encerramento e continua jogando normalmente!
    if (this.sim_outcome) {
      this._log('Oponente enviou nova jogada após fim simulado; mantendo batalha ativa.');
      this._clear_end_grace_timer();
      this.sim_outcome = null;
      this._resync_alive_ships_after_desync(parsed.moves);
    }

    this.enemy_moves = parsed.moves;
    if (parsed.black_hole_destinations) {
      this.pending_bh_dests = parsed.black_hole_destinations;
    }

    if (this._is_reactive() && this.my_moves === null) {
      // Planeja usando apenas o estado anterior da arena (antes de apply_turn) e responde em seguida.
      this._schedule_next_turn(this.action_delay_ms);
      return;
    }

    this._try_resolve_turn();
  }

  _try_resolve_turn() {
    if (!this.my_moves || !this.enemy_moves || !this.sim) return;

    const team1_moves = this.equipe === 1 ? this.my_moves : this.enemy_moves;
    const team2_moves = this.equipe === 2 ? this.my_moves : this.enemy_moves;
    const bh_dests = this.pending_bh_dests;

    this.my_moves = null;
    this.enemy_moves = null;
    this.pending_bh_dests = null;

    const result = this.sim.apply_turn(team1_moves, team2_moves, bh_dests);
    this.emit('turn_resolved', result);

    if (result.outcome || result.round >= this.max_rounds) {
      const final_outcome = result.outcome || 'draw';
      if (this._is_reactive() && this.end_grace_ms > 0) {
        // No modo reativo, aguarda o cliente Flash/Ruffle confirmar o fim (ou enviar outro turno em caso de desync)
        // antes de abandonar a batalha, com timeout de segurança de end_grace_ms.
        this.sim_outcome = { outcome: final_outcome, rounds: result.round };
        this._clear_end_grace_timer();
        this.end_grace_timer = this._schedule(() => {
          this.end_grace_timer = null;
          if (this.state === STATE.IN_BATTLE && this.sim_outcome) {
            const pending = this.sim_outcome;
            this._finish_battle(pending.outcome, pending.rounds);
          }
        }, this.end_grace_ms);
        return;
      }
      this._finish_battle(final_outcome, result.round);
      return;
    }

    const enemy_killed = result.destroyed.some((s) => s.team !== this.equipe);
    if (enemy_killed) {
      this._send_recado(pick(this.battle_kill_lines, this.rng));
    } else if (result.round % 3 === 0 && this.rng() < 0.5) {
      this._send_recado(pick(this.battle_taunts, this.rng));
    }

    if (!this._is_reactive()) {
      this._schedule_next_turn();
    }
  }

  _finish_battle(outcome, rounds, options = {}) {
    const opp = this.opponent;
    const i_won = (outcome === 'team1' && this.equipe === 1) || (outcome === 'team2' && this.equipe === 2);

    if (i_won && !options.skip_winner_broadcast) {
      this.client.send_chat(
        `<font color="#ffffff" size="12">Batalha encerrada: ${this.username} derrotou ${opp}. A batalha durou ${rounds} rounds.</font>\n`
      );
    } else if (outcome === 'draw' && this.equipe === 1 && !options.skip_winner_broadcast) {
      this.client.send_chat(
        `<font color="#ffffff" size="12">Batalha encerrada: ${this.username} e ${opp} empataram. A batalha durou ${rounds} rounds.</font>\n`
      );
    }

    this._log(`Batalha encerrada contra ${opp} (resultado=${outcome}, rounds=${rounds})`);
    this._reset_battle_state();
    this.state = STATE.IDLE;
    if (i_won || (outcome === 'draw' && this.equipe === 1) || options.skip_winner_broadcast) {
      this._send_back_to_chat();
    } else {
      // Garante que o vencedor envie "Batalha encerrada" antes de removermos a batalha com backtochat
      this._schedule(() => this._send_back_to_chat(), Math.max(this.action_delay_ms * 2, 50));
    }
    this.emit('battle_ended', { opponent: opp, outcome, rounds, won: i_won });
  }

  _on_afinou(sender) {
    if (sender !== this.opponent) {
      return;
    }
    this._log(`${sender} desistiu da batalha (afinou).`);
    this._reset_battle_state();
    this.state = STATE.IDLE;
    this._send_back_to_chat();
    this.emit('battle_aborted', { reason: 'afinou', opponent: sender });
  }

  _on_recado(sender) {
    if (sender !== this.opponent || this.state !== STATE.IN_BATTLE) {
      return;
    }
    if (this.rng() < 0.4) {
      this._schedule(() => this._send_recado(pick(this.battle_taunts, this.rng)), 500);
    }
  }
}

module.exports = { BotAgent, STATE };
