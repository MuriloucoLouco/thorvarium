'use strict';

const {
  ARENA,
  TEAM_SIZE,
  TOTAL_SHIPS,
  WEAPONS,
  SHIP_MODELS,
  SPAWN_POSITIONS,
} = require('../../bots/game_data.js');
const {
  GEOMETRY_V1,
  GEOMETRY_V2,
  quantize_twips,
  aabb_intersects,
  get_ship_nave_aabb,
  get_ship_centro_aabb,
  get_projectile_aabb,
  get_laser_gambi_aabb,
  get_asteroid_hit_aabb,
  get_black_hole_hit_aabb,
  get_autodestruct_aabb,
  get_emp_aabb,
} = require('./geometry.js');

const C = GEOMETRY_V2.constants;
const SIM_STEPS = C.STEPS;        // 50 (divisor deltaX / 50 definido no Frame 2 de Sprite_421)
const MOVEMENT_FRAMES = 49;       // Sprite_421 coloca o clip enterFrame no Frame 3 -> executa nos frames 4..52 (49 ticks)
const LASER_START_STEP = 13;      // Sprite_421 spawna laser no Frame 15 -> primeiro enterFrame no Frame 16 (step 13)
const LASER_END_STEP = 17;        // Sprite_421 remove laser no Frame 20 após enterFrame do Frame 20 (step 17 -> 5 ticks)
const POST_TURN_TICKS = 30;       // Sub-opção 2: janela fixa pós-turno (~790px de alcance para torpedos + explosões/EMP/granada)

function flash_rotation_deg(dx, dy) {
  return (-180 * Math.atan2(dx, dy)) / Math.PI;
}

const DANOMINA = 400; // thorvarium1.2.swf / thorvarium1.3.swf
const MINE_HALF_SIZE = 6.55; // Sprite_334 (mina0) frame 1 bounds: [-6.55, 6.55]

function get_mine_aabb(mine) {
  return {
    xmin: mine.x - MINE_HALF_SIZE,
    xmax: mine.x + MINE_HALF_SIZE,
    ymin: mine.y - MINE_HALF_SIZE,
    ymax: mine.y + MINE_HALF_SIZE,
  };
}

class BattleEngine {
  constructor({ team1_choices = null, team2_choices = null, geom = null, version = 'v2' } = {}) {
    this.geom = geom || (version === 'v1' ? GEOMETRY_V1 : GEOMETRY_V2);
    this.version = version;
    this.round = 1;
    this.team1_choices = null;
    this.team2_choices = null;
    this.pending_moves = { 1: null, 2: null };
    this.pending_black_hole_dests = null;
    this.scenario = { cenario: 0, asteroids: [], black_hole: null };
    this.ships = new Map();
    this.mines = []; // usado apenas em version === 'v1' (1.2 / 1.3)
    this.initialized = false;
    this.outcome = null;
    this.final_round = null;

    if (team1_choices) this.set_choices(1, team1_choices);
    if (team2_choices) this.set_choices(2, team2_choices);
  }

  has_choices(team) {
    if (team === 1) return this.team1_choices !== null;
    if (team === 2) return this.team2_choices !== null;
    return false;
  }

  has_pending_moves(team) {
    return (team === 1 || team === 2) && this.pending_moves[team] !== null;
  }

  set_choices(team, choices) {
    if (team === 1) {
      if (this.team1_choices !== null) return false;
      this.team1_choices = choices;
    } else if (team === 2) {
      if (this.team2_choices !== null) return false;
      this.team2_choices = choices;
    } else {
      return false;
    }
    if (this.team1_choices && this.team2_choices && !this.initialized) {
      this._init_battle();
    }
    return true;
  }

  _init_battle() {
    // Em thorvarium2.swf, a equipe 1 (desafiante) define o cenário, com fallback para equipe 2
    if (this.team1_choices.scenario && this.team1_choices.scenario.cenario !== 0) {
      this.scenario = this._clone_scenario(this.team1_choices.scenario);
    } else if (this.team2_choices.scenario && this.team2_choices.scenario.cenario !== 0) {
      this.scenario = this._clone_scenario(this.team2_choices.scenario);
    } else {
      this.scenario = { cenario: 0, asteroids: [], black_hole: null };
    }

    const setup_team = (team, choices) => {
      const offset = (team - 1) * TEAM_SIZE;
      for (let k = 0; k < TEAM_SIZE; k += 1) {
        const id = offset + k + 1;
        const spec = choices.ships[k];
        const model = SHIP_MODELS[spec.model] || SHIP_MODELS[3];
        const spawn = SPAWN_POSITIONS[id];
        this.ships.set(id, {
          id,
          team,
          model: model.id,
          speed: model.speed,
          hp: model.max_hp,
          max_hp: model.max_hp,
          arma1: spec.arma1,
          arma2: spec.arma2,
          x: spawn.x,
          y: spawn.y,
          prev_x: spawn.x,
          prev_y: spawn.y,
          rotation: spawn.rotation,
          alive: true,
          exploding_ticks: 0,
          can_cloak: true,
          cloaked: false,
          shield: false,
          disabled: false,
          last_dest_x: spawn.x,
          last_dest_y: spawn.y,
          last_arma: WEAPONS.NONE,
        });
      }
    };

    setup_team(1, this.team1_choices);
    setup_team(2, this.team2_choices);
    this.initialized = true;
  }

  _clone_scenario(sc) {
    return {
      cenario: sc.cenario || 0,
      asteroids: Array.isArray(sc.asteroids) ? sc.asteroids.map((a) => ({ ...a })) : [],
      black_hole: sc.black_hole
        ? {
            x: sc.black_hole.x,
            y: sc.black_hole.y,
            destinations: { ...(sc.black_hole.destinations || {}) },
          }
        : null,
    };
  }

  submit_moves(team, moves_data) {
    if (team !== 1 && team !== 2) return false;
    this.pending_moves[team] = moves_data.moves;
    if (team === 1 && moves_data.black_hole_destinations) {
      this.pending_black_hole_dests = moves_data.black_hole_destinations;
    }
    return this.pending_moves[1] !== null && this.pending_moves[2] !== null;
  }

  resolve_pending_turn() {
    if (!this.pending_moves[1] || !this.pending_moves[2]) {
      return null;
    }
    const t1 = this.pending_moves[1];
    const t2 = this.pending_moves[2];
    const bh = this.pending_black_hole_dests;
    this.pending_moves[1] = null;
    this.pending_moves[2] = null;
    this.pending_black_hole_dests = null;
    return this.resolve_turn(t1, t2, bh);
  }

  get_team_ships(team, only_alive = true) {
    const out = [];
    for (const ship of this.ships.values()) {
      if (ship.team === team && (!only_alive || ship.alive)) {
        out.push(ship);
      }
    }
    return out;
  }

  get_enemy_ships(team, only_alive = true) {
    return this.get_team_ships(team === 1 ? 2 : 1, only_alive);
  }

  /**
   * Executa um turno completo frame-a-frame fiel ao Sprite_421 + Sprite_496/500/503/507/517
   * e Sprite_493 (atualizaEnergia) de thorvarium2.swf.
   */
  resolve_turn(team1_moves, team2_moves, black_hole_destinations = null) {
    const move_map = new Map();
    for (const m of [...team1_moves, ...team2_moves]) {
      move_map.set(m.ship_id, m);
    }

    if (black_hole_destinations && this.scenario.cenario === 2 && this.scenario.black_hole) {
      this.scenario.black_hole.destinations = { ...black_hole_destinations };
    }

    const deltas = new Map();
    const turn_orders = new Map();
    const torpedoes = [];
    const granadas = [];
    const lasers = new Map(); // shooter_id -> laser obj
    const destroyed = [];
    const events = [];

    const trigger_atualiza_energia = (ship) => {
      if (!ship.alive) return;
      const pct = (ship.hp / ship.max_hp) * 100;
      // Fiel a DefineSprite_493: `if (!(0 < porcentagem)) { explosao.play(); }`
      if (!(0 < pct) && ship.exploding_ticks === 0) {
        ship.exploding_ticks = 1;
      }
    };

    const advance_ship_explosions = () => {
      for (const ship of this.ships.values()) {
        if (!ship.alive || ship.exploding_ticks === 0) continue;
        ship.exploding_ticks += 1;
        // Sprite_492 tem 6 frames: frame 6 remove a nave e o laser dela
        if (ship.exploding_ticks >= 6) {
          ship.alive = false;
          ship.hp = Math.max(0, ship.hp);
          lasers.delete(ship.id);
          destroyed.push(ship);
        }
      }
    };

    // Frame 2 (Sprite_421): calcula deltaX/deltaY e zera desligada
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      const ship = this.ships.get(i);
      if (!ship || !ship.alive) continue;
      ship.prev_x = ship.x;
      ship.prev_y = ship.y;

      const m = move_map.get(i);
      ship.disabled = false;

      if (!m) {
        ship.shield = false;
        ship.cloaked = false;
        deltas.set(i, { dx: 0, dy: 0 });
        turn_orders.set(i, { arma: WEAPONS.NONE, tx: ship.x, ty: ship.y });
        continue;
      }

      ship.rotation = m.rotation;
      ship.last_dest_x = m.x;
      ship.last_dest_y = m.y;
      ship.last_arma = m.arma;
      ship.cloaked = m.arma === WEAPONS.CLOAK && ship.can_cloak;
      ship.can_cloak = !ship.cloaked;

      deltas.set(i, { dx: m.x - ship.x, dy: m.y - ship.y });
      turn_orders.set(i, { arma: m.arma, tx: m.tx, ty: m.ty });
    }

    // Frame 3 (Sprite_421): spawna torpedo, granada, torpedo triplo e ativa escudo
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      const ship = this.ships.get(i);
      if (!ship || !ship.alive) continue;
      const ord = turn_orders.get(i);
      if (!ord) continue;

      if (ord.arma === WEAPONS.TORPEDO) {
        torpedoes.push({
          shooter: i,
          x: ship.x,
          y: ship.y,
          rotation: flash_rotation_deg(ord.tx - ship.x, ord.ty - ship.y),
          scale: 1,
          bola_y: 0,
          dano: C.DANOTORPEDO,
          active: true,
        });
      } else if (ord.arma === WEAPONS.GRENADE) {
        const dist = Math.hypot(ord.tx - ship.x, ord.ty - ship.y);
        granadas.push({
          shooter: i,
          x: ship.x,
          y: ship.y,
          rotation: flash_rotation_deg(ord.tx - ship.x, ord.ty - ship.y),
          scale: 1,
          bola_y: 0,
          vgranada: dist / SIM_STEPS,
          dano: C.DANOGRANADA,
          atingidas: new Set(),
          exploding_frame: 0, // 0 = voando, 2..12 = explodindo, 13 = removida
          active: true,
        });
      } else if (ord.arma === WEAPONS.TRIPLE_TORPEDO) {
        const base_rot = flash_rotation_deg(ord.tx - ship.x, ord.ty - ship.y);
        for (let j = 0; j < 3; j += 1) {
          torpedoes.push({
            shooter: i,
            x: ship.x,
            y: ship.y,
            rotation: -30 + 30 * j + base_rot,
            scale: this.geom.torpedo.triple_scale,
            bola_y: 0,
            dano: C.DANOTORPEDO / 3,
            active: true,
          });
        }
      } else if (ord.arma === WEAPONS.SHIELD) {
        if (this.version === 'v1') {
          // Em 1.2/1.3, arma 4 é Mina (DANOMINA = 400), armada no fim do turno
          this.mines.push({
            x: ship.x,
            y: ship.y,
            armed: false,
            active: true,
          });
        } else {
          ship.shield = true;
        }
      }
    }

    const step_granadas = () => {
      if (granadas.length === 0) return;
      const scales = this.geom.granada.explosion_scales;
      for (const gran of granadas) {
        if (!gran.active) continue;
        gran.bola_y = quantize_twips(gran.bola_y + gran.vgranada);

        let local_bounds = this.geom.granada.flight_bounds;
        if (gran.exploding_frame >= 2) {
          if (gran.exploding_frame >= 13) {
            gran.active = false;
            continue;
          }
          const sc = scales[Math.min(scales.length - 1, gran.exploding_frame - 2)];
          const eb = this.geom.granada.explosion_shape_bounds;
          local_bounds = {
            xmin: eb.xmin * sc,
            xmax: eb.xmax * sc,
            ymin: eb.ymin * sc,
            ymax: eb.ymax * sc,
          };
        }

        const gran_aabb = get_projectile_aabb(gran, local_bounds);
        for (let j = 1; j <= TOTAL_SHIPS; j += 1) {
          if (j === gran.shooter) continue;
          const target = this.ships.get(j);
          if (!target || !target.alive || gran.atingidas.has(j)) continue;
          if (aabb_intersects(gran_aabb, get_ship_nave_aabb(target, this.geom))) {
            gran.atingidas.add(j);
            if (gran.exploding_frame === 0) {
              gran.exploding_frame = 2;
            }
            const mult = target.shield ? 0.5 : 1;
            target.hp -= gran.dano * mult;
            trigger_atualiza_energia(target);
            events.push({ type: 'granada_hit', shooter: gran.shooter, target: j, dmg: gran.dano * mult });
          }
        }

        if (gran.exploding_frame >= 2) {
          gran.exploding_frame += 1;
          if (gran.exploding_frame >= 13) {
            gran.active = false;
          }
        }
      }
    };

    const step_torpedoes = () => {
      for (const torp of torpedoes) {
        if (!torp.active) continue;
        torp.bola_y = quantize_twips(torp.bola_y + C.VTORPEDO);
        const torp_aabb = get_projectile_aabb(torp, this.geom.torpedo.bola_bounds);

        if (
          torp_aabb.xmin > ARENA.max_x + 250 ||
          torp_aabb.xmax < ARENA.min_x - 250 ||
          torp_aabb.ymin > ARENA.max_y + 250 ||
          torp_aabb.ymax < ARENA.min_y - 250
        ) {
          torp.active = false;
          continue;
        }

        let hit = false;
        for (let j = 1; j <= TOTAL_SHIPS; j += 1) {
          if (j === torp.shooter) continue;
          const target = this.ships.get(j);
          if (!target || !target.alive) continue;
          if (aabb_intersects(torp_aabb, get_ship_nave_aabb(target, this.geom))) {
            const mult = target.shield ? 0.5 : 1;
            target.hp -= torp.dano * mult;
            trigger_atualiza_energia(target);
            torp.active = false;
            hit = true;
            events.push({ type: 'torpedo_hit', shooter: torp.shooter, target: j, dmg: torp.dano * mult });
            break;
          }
        }
        if (hit) continue;

        // Fiel ao Sprite_496: loop k = 1 .. nasteroides (ast0 NÃO colide)
        if (this.scenario.cenario === 1 && this.scenario.asteroids.length > 1) {
          for (let k = 1; k < this.scenario.asteroids.length; k += 1) {
            const ast_aabb = get_asteroid_hit_aabb(this.scenario.asteroids[k], this.geom);
            if (aabb_intersects(torp_aabb, ast_aabb)) {
              torp.active = false;
              break;
            }
          }
        }

        // Em 1.2/1.3, torpedo destrói minas armadas no caminho
        if (this.version === 'v1' && torp.active) {
          for (const mine of this.mines) {
            if (!mine.active || !mine.armed) continue;
            if (aabb_intersects(torp_aabb, get_mine_aabb(mine))) {
              mine.active = false;
              torp.active = false;
              events.push({ type: 'mine_destroyed', by: 'torpedo', shooter: torp.shooter });
              break;
            }
          }
        }
      }
    };

    // Frames 4..52 (49 ticks de enterFrame no Sprite_421)
    for (let step = 1; step <= MOVEMENT_FRAMES; step += 1) {
      // Frame 15: spawna lasers
      if (step === LASER_START_STEP) {
        for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
          const ship = this.ships.get(i);
          const ord = turn_orders.get(i);
          if (!ship || !ship.alive || !ord || ord.arma !== WEAPONS.LASER) continue;
          lasers.set(i, {
            shooter: i,
            x: ship.x,
            y: ship.y,
            p2x: ord.tx,
            p2y: ord.ty,
            rotation: flash_rotation_deg(ord.tx - ship.x, ord.ty - ship.y),
            dano: C.DANOLASER,
          });
        }
      }

      // Frame 20: remove lasers
      if (step === LASER_END_STEP + 1) {
        lasers.clear();
      }

      // No Ruffle, clips duplicados (torpedos, granadas, lasers) rodam enterFrame ANTES do movedor mover as naves
      step_torpedoes();
      step_granadas();

      // Lasers ativos (Sprite_500 enterFrame)
      for (const laser of lasers.values()) {
        const shooter = this.ships.get(laser.shooter);
        if (!shooter || !shooter.alive) continue;
        laser.x = shooter.x;
        laser.y = shooter.y;
        laser.rotation = flash_rotation_deg(laser.p2x - laser.x, laser.p2y - laser.y);

        for (let j = 1; j <= TOTAL_SHIPS; j += 1) {
          if (j === laser.shooter) continue;
          const target = this.ships.get(j);
          if (!target || !target.alive) continue;
          const target_aabb = get_ship_nave_aabb(target, this.geom);
          for (const ty of this.geom.laser.gambi_ty) {
            if (aabb_intersects(get_laser_gambi_aabb(laser, ty, this.geom), target_aabb)) {
              const mult = target.shield ? 0.5 : 1;
              target.hp -= laser.dano * mult;
              trigger_atualiza_energia(target);
              events.push({ type: 'laser_hit', shooter: laser.shooter, target: j, dmg: laser.dano * mult });
              break;
            }
          }
        }
      }

      // Movimento e colisões de nave (Sprite_421 Frame 3 enterFrame)
      for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
        const ship_i = this.ships.get(i);
        if (!ship_i || !ship_i.alive) continue;
        const d = deltas.get(i);
        if (d) {
          // Fiel ao Ruffle (`Twips::from_pixels` trunca cada atribuição _x/_y em 1/20 px)
          ship_i.x = quantize_twips(ship_i.x + d.dx / SIM_STEPS);
          ship_i.y = quantize_twips(ship_i.y + d.dy / SIM_STEPS);
        }

        const centro_i = get_ship_centro_aabb(ship_i, this.geom);

        // Colisão nave-nave fiel ao Sprite_421 enterFrame:
        // loop j=1..6, i != j (ambos os pares (i,j) e (j,i) são processados), sem escudo, /100 por frame
        for (let j = 1; j <= TOTAL_SHIPS; j += 1) {
          if (i === j) continue;
          const ship_j = this.ships.get(j);
          if (!ship_j || !ship_j.alive) continue;
          if (aabb_intersects(centro_i, get_ship_nave_aabb(ship_j, this.geom))) {
            ship_i.hp -= ship_j.max_hp / 100;
            trigger_atualiza_energia(ship_i);
            ship_j.hp -= ship_i.max_hp / 100;
            trigger_atualiza_energia(ship_j);
          }
        }

        // Colisão nave-asteroide fiel: loop k = 1..nasteroides (ast0 ignorado!)
        if (this.scenario.cenario === 1 && this.scenario.asteroids.length > 1) {
          for (let k = 1; k < this.scenario.asteroids.length; k += 1) {
            const ast_aabb = get_asteroid_hit_aabb(this.scenario.asteroids[k], this.geom);
            if (aabb_intersects(centro_i, ast_aabb)) {
              ship_i.hp -= C.DANOASTEROIDE;
              trigger_atualiza_energia(ship_i);
            }
          }
        }

        // Buraco negro (cenario === 2)
        if (this.scenario.cenario === 2 && this.scenario.black_hole) {
          const bh_aabb = get_black_hole_hit_aabb(this.scenario.black_hole, this.geom);
          if (aabb_intersects(centro_i, bh_aabb)) {
            const dests = this.scenario.black_hole.destinations || {};
            if (dests[`pbx${i}`] !== undefined && dests[`pby${i}`] !== undefined) {
              ship_i.x = dests[`pbx${i}`];
              ship_i.y = dests[`pby${i}`];
              if (d) {
                d.dx = 0;
                d.dy = 0;
              }
              events.push({ type: 'black_hole_teleport', ship: i, x: ship_i.x, y: ship_i.y });
            }
          }
        }

        // Minas armadas (1.2 / 1.3)
        if (this.version === 'v1') {
          for (const mine of this.mines) {
            if (!mine.active || !mine.armed) continue;
            if (aabb_intersects(centro_i, get_mine_aabb(mine))) {
              mine.active = false;
              ship_i.hp -= DANOMINA;
              trigger_atualiza_energia(ship_i);
              events.push({ type: 'mine_hit', target: i, dmg: DANOMINA });
            }
          }
        }
      }

      advance_ship_explosions();
    }

    // Frame 52 (Sprite_421): fim de turno (escudo off, autodestruição, EMP, granada.bola.play())
    const autodestructs = [];
    const emps = [];

    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      const ship = this.ships.get(i);
      if (!ship || !ship.alive) continue;
      const ord = turn_orders.get(i);
      if (!ord) continue;

      if (ord.arma === WEAPONS.SHIELD && this.version !== 'v1') {
        ship.shield = false;
      } else if (ord.arma === WEAPONS.AUTODESTRUCT) {
        autodestructs.push({
          shooter: i,
          x: ship.x,
          y: ship.y,
          dano: C.DANOAUTODESTRUCT,
          frame: 2,
        });
        ship.hp = 0;
        ship.alive = false;
        destroyed.push(ship);
      } else if (ord.arma === WEAPONS.EMP) {
        emps.push({
          shooter: i,
          x: ship.x,
          y: ship.y,
          frame: 2,
        });
      } else if (ord.arma === WEAPONS.GRENADE) {
        for (const gran of granadas) {
          if (gran.shooter === i && gran.active && gran.exploding_frame === 0) {
            gran.exploding_frame = 2;
          }
        }
      }
    }

    // Frame 1 (Sprite_421 wrap após Frame 52 -> stop()):
    // Fiel ao quirk clássico de DefineSprite_421 Frame 1: se duas naves terminam o turno
    // encostadas (`centro.hitTest(nave)`), aplica dano de `resistenciamaxima` INTEIRA (não /100),
    // lendo `descontoescudo` apenas da nave `j` e processando cada par `(i, j)` e `(j, i)`.
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      const ship_i = this.ships.get(i);
      if (!ship_i || !ship_i.alive) continue;
      const centro_i = get_ship_centro_aabb(ship_i, this.geom);
      for (let j = 1; j <= TOTAL_SHIPS; j += 1) {
        if (i === j) continue;
        const ship_j = this.ships.get(j);
        if (!ship_j || !ship_j.alive) continue;
        if (aabb_intersects(centro_i, get_ship_nave_aabb(ship_j, this.geom))) {
          const desconto = ship_j.shield ? 0.5 : 1;
          ship_i.hp -= ship_j.max_hp * desconto;
          trigger_atualiza_energia(ship_i);
          ship_j.hp -= ship_i.max_hp * desconto;
          trigger_atualiza_energia(ship_j);
        }
      }
    }

    // Ticks pós-turno para concluir EMP (f2), Autodestruição (f6), explosão da Granada (f2..13) e Sprite_492 (f2..6)
    for (let pt = 0; pt < POST_TURN_TICKS; pt += 1) {
      for (const emp of emps) {
        if (emp.frame === this.geom.emp.hit_frame) {
          const emp_aabb = get_emp_aabb(emp.x, emp.y, this.geom);
          for (let j = 1; j <= TOTAL_SHIPS; j += 1) {
            const target = this.ships.get(j);
            if (!target || !target.alive) continue;
            if (aabb_intersects(emp_aabb, get_ship_nave_aabb(target, this.geom))) {
              target.disabled = true;
              events.push({ type: 'emp_hit', shooter: emp.shooter, target: j });
            }
          }
        }
        emp.frame += 1;
      }

      for (const ad of autodestructs) {
        if (ad.frame === this.geom.autodestruct.hit_frame) {
          const ad_aabb = get_autodestruct_aabb(ad.x, ad.y, this.geom);
          for (let j = 1; j <= TOTAL_SHIPS; j += 1) {
            const target = this.ships.get(j);
            if (!target || !target.alive) continue;
            if (aabb_intersects(ad_aabb, get_ship_nave_aabb(target, this.geom))) {
              // Fiel a DefineSprite_503 Frame 6 em SWF5:
              // 1ª linha: resistencia -= _parent.dano * descontoescudo (_root.dano é undefined => 0 em SWF5)
              // 2ª linha: resistencia -= this.dano (ignora descontoescudo!)
              target.hp -= ad.dano;
              trigger_atualiza_energia(target);
              events.push({ type: 'autodestruct_hit', shooter: ad.shooter, target: j, dmg: ad.dano });
            }
          }
        }
        ad.frame += 1;
      }

      step_torpedoes();
      step_granadas();
      advance_ship_explosions();
    }

    // Em 1.2/1.3, minas recém-lançadas ficam armadas para os próximos turnos e limpamos minas inativas
    if (this.version === 'v1') {
      for (const mine of this.mines) {
        if (mine.active) mine.armed = true;
      }
      this.mines = this.mines.filter((m) => m.active);
    }

    // Garante que qualquer nave cuja explosão começou seja marcada como morta antes do checaGameOver
    for (const ship of this.ships.values()) {
      if (ship.alive && ship.exploding_ticks > 0) {
        ship.alive = false;
        ship.hp = Math.max(0, ship.hp);
        destroyed.push(ship);
      }
    }

    // checaGameOver() fiel ao frame_145 de thorvarium2.swf:
    // mortas1 conta 1..3; mortas2 conta 3..6 (inclui nave 3!)
    let mortas1 = 0;
    let mortas2 = 0;
    for (let i = 1; i <= 3; i += 1) {
      const s = this.ships.get(i);
      if (!s || !s.alive) mortas1 += 1;
    }
    for (let i = 3; i <= 6; i += 1) {
      const s = this.ships.get(i);
      if (!s || !s.alive) mortas2 += 1;
    }

    let outcome = null;
    if (mortas1 >= 3 && mortas2 >= 3) {
      outcome = 'draw';
    } else if (mortas1 >= 3) {
      outcome = 'team2';
    } else if (mortas2 >= 3) {
      outcome = 'team1';
    }

    const completed_round = this.round;
    if (outcome) {
      this.outcome = outcome;
      this.final_round = completed_round;
    } else {
      this.round += 1;
    }

    return {
      round: completed_round,
      events,
      destroyed,
      alive1: this.get_team_ships(1, true).length,
      alive2: this.get_team_ships(2, true).length,
      outcome,
    };
  }

  get_snapshot() {
    const ships = [];
    for (const s of this.ships.values()) {
      ships.push({
        id: s.id,
        team: s.team,
        model: s.model,
        hp: s.hp,
        max_hp: s.max_hp,
        x: s.x,
        y: s.y,
        rotation: s.rotation,
        alive: s.alive,
        disabled: s.disabled,
        can_cloak: s.can_cloak,
      });
    }
    return {
      round: this.round,
      initialized: this.initialized,
      outcome: this.outcome,
      final_round: this.final_round,
      scenario: this.scenario,
      ships,
    };
  }
}

module.exports = {
  BattleEngine,
  flash_rotation_deg,
  SIM_STEPS,
};
