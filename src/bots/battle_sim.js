'use strict';

const {
  ARENA,
  DAMAGE,
  WEAPONS,
  SHIP_MODELS,
  SPAWN_POSITIONS,
} = require('./game_data.js');

// Constantes alinhadas ao tag#963 (52 frames, ~50 passos de movimento) e tag#1042 (VTORPEDO=10) do thorvarium2.swf
const SIM_STEPS = 50;
const TORPEDO_SPEED = 10; // VTORPEDO = 10 px/frame
const LASER_START_STEP = 22;
const LASER_END_STEP = 28; // 7 frames * DANOLASER(20) = 140
const SHIP_HIT_RADIUS = 24;
const TORPEDO_HIT_RADIUS = 22;
const GRENADE_RADIUS = 70;
const AUTODESTRUCT_RADIUS = 95;
const EMP_RADIUS = 110;
const ASTEROID_RADIUS = 32;
const BLACK_HOLE_RADIUS = 38;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function dist(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

// Distância mínima de um ponto (px, py) ao segmento (ax, ay)-(bx, by)
function point_to_segment_dist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len_sq = dx * dx + dy * dy;
  if (len_sq === 0) return dist(px, py, ax, ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / len_sq, 0, 1);
  return dist(px, py, ax + t * dx, ay + t * dy);
}

function segment_hits_asteroid(ax, ay, bx, by, scenario, extra_radius = 0) {
  if (!scenario || scenario.cenario !== 1 || !Array.isArray(scenario.asteroids)) {
    return false;
  }
  const r = ASTEROID_RADIUS + extra_radius;
  for (const ast of scenario.asteroids) {
    const cx = ast.x + ARENA.cx0;
    const cy = ast.y + ARENA.cy0;
    if (point_to_segment_dist(cx, cy, ax, ay, bx, by) <= r) {
      return true;
    }
  }
  return false;
}

class BattleSim {
  constructor({ team1_choices, team2_choices }) {
    this.scenario = team2_choices.scenario || team1_choices.scenario || { cenario: 0, asteroids: [], black_hole: null };
    this.round = 1;
    this.ships = new Map();

    const setup_team = (team, choices) => {
      const offset = (team - 1) * 3;
      for (let k = 0; k < 3; k += 1) {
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
          can_cloak: true,
          cloaked: false,
          shield: false,
          disabled: false,
        });
      }
    };

    setup_team(1, team1_choices);
    setup_team(2, team2_choices);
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

  apply_turn(team1_moves, team2_moves, black_hole_destinations = null) {
    const move_map = new Map();
    for (const m of [...team1_moves, ...team2_moves]) {
      move_map.set(m.ship_id, m);
    }

    if (black_hole_destinations && this.scenario.cenario === 2 && this.scenario.black_hole) {
      this.scenario.black_hole.destinations = black_hole_destinations;
    }

    // 1. Prepara movimento, escudos, invisibilidade e projéteis de torpedo (spawnados no início do turno, tag#963 pool@1348)
    const trajectories = new Map();
    const torpedoes = [];

    for (const ship of this.ships.values()) {
      if (!ship.alive) continue;
      ship.prev_x = ship.x;
      ship.prev_y = ship.y;

      const m = move_map.get(ship.id);
      if (!m || ship.disabled) {
        ship.shield = false;
        ship.cloaked = false;
        ship.disabled = false;
        trajectories.set(ship.id, { x0: ship.x, y0: ship.y, x1: ship.x, y1: ship.y, arma: WEAPONS.NONE, tx: ship.x, ty: ship.y });
        continue;
      }

      const dx = m.x - ship.x;
      const dy = m.y - ship.y;
      const d = Math.hypot(dx, dy);
      let dest_x = clamp(m.x, ARENA.min_x, ARENA.max_x);
      let dest_y = clamp(m.y, ARENA.min_y, ARENA.max_y);
      if (d > ship.speed && d > 0) {
        dest_x = clamp(ship.x + (dx / d) * ship.speed, ARENA.min_x, ARENA.max_x);
        dest_y = clamp(ship.y + (dy / d) * ship.speed, ARENA.min_y, ARENA.max_y);
      }

      ship.rotation = m.rotation;
      ship.shield = m.arma === WEAPONS.SHIELD;
      ship.cloaked = m.arma === WEAPONS.CLOAK && ship.can_cloak;
      ship.can_cloak = !ship.cloaked;

      const tr = {
        x0: ship.x,
        y0: ship.y,
        x1: dest_x,
        y1: dest_y,
        arma: m.arma,
        tx: m.tx,
        ty: m.ty,
      };
      trajectories.set(ship.id, tr);

      if (m.arma === WEAPONS.TORPEDO || m.arma === WEAPONS.TRIPLE_TORPEDO) {
        const base_angle = Math.atan2(m.ty - ship.y, m.tx - ship.x);
        const offsets = m.arma === WEAPONS.TRIPLE_TORPEDO ? [-Math.PI / 6, 0, Math.PI / 6] : [0];
        const dmg = m.arma === WEAPONS.TRIPLE_TORPEDO ? DAMAGE.triple : DAMAGE.torpedo;
        for (const ang_off of offsets) {
          const ang = base_angle + ang_off;
          torpedoes.push({
            shooter_id: ship.id,
            x: ship.x,
            y: ship.y,
            vx: Math.cos(ang) * TORPEDO_SPEED,
            vy: Math.sin(ang) * TORPEDO_SPEED,
            dmg,
            active: true,
          });
        }
      }
    }

    const damage_acc = new Map();
    const add_damage = (ship_id, amount) => {
      const target = this.ships.get(ship_id);
      if (!target || !target.alive) return;
      // descontoescudo = 0.5 confirmado em tag#1042 do thorvarium2.swf
      const mult = target.shield ? 0.5 : 1;
      damage_acc.set(ship_id, (damage_acc.get(ship_id) || 0) + amount * mult);
    };

    // 2. Simula os 50 frames do turno: movimento, colisões, torpedos (com bloqueio de asteroide) e laser no meio do turno
    const collided_pairs = new Set();
    const asteroid_hits = new Map(); // `${ship_id}:${ast_idx}` -> frames de colisão

    for (let step = 1; step <= SIM_STEPS; step += 1) {
      const frac = step / SIM_STEPS;
      for (const ship of this.ships.values()) {
        if (!ship.alive) continue;
        const tr = trajectories.get(ship.id);
        ship.x = tr.x0 + (tr.x1 - tr.x0) * frac;
        ship.y = tr.y0 + (tr.y1 - tr.y0) * frac;
      }

      const alive_list = [...this.ships.values()].filter((s) => s.alive);

      // 2a. Colisão nave-nave
      for (let i = 0; i < alive_list.length; i += 1) {
        for (let j = i + 1; j < alive_list.length; j += 1) {
          const a = alive_list[i];
          const b = alive_list[j];
          const pair_key = `${a.id}:${b.id}`;
          if (collided_pairs.has(pair_key)) continue;
          if (dist(a.x, a.y, b.x, b.y) <= SHIP_HIT_RADIUS * 1.4) {
            collided_pairs.add(pair_key);
            add_damage(a.id, b.max_hp);
            add_damage(b.id, a.max_hp);
          }
        }
      }

      // 2b. Colisão nave-asteroide (DANOASTEROIDE = 20 por frame de sobreposição, tag#963 pool@3627)
      if (this.scenario.cenario === 1) {
        this._apply_asteroid_collisions(alive_list, asteroid_hits, add_damage);
      }

      // 2c. Teleporte de buraco negro (cenario === 2)
      if (this.scenario.cenario === 2 && this.scenario.black_hole) {
        const bh = this.scenario.black_hole;
        for (const ship of alive_list) {
          if (dist(ship.x, ship.y, bh.x + ARENA.cx0, bh.y + ARENA.cy0) <= BLACK_HOLE_RADIUS) {
            const tr = trajectories.get(ship.id);
            const nx = bh.destinations[`pbx${ship.id}`] || ship.x;
            const ny = bh.destinations[`pby${ship.id}`] || ship.y;
            ship.x = nx;
            ship.y = ny;
            tr.x0 = nx;
            tr.y0 = ny;
            tr.x1 = nx;
            tr.y1 = ny;
          }
        }
      }

      // 2d. Avança torpedos (VTORPEDO = 10 px/frame) e checa asteroide + naves (tag#1042)
      for (const torp of torpedoes) {
        if (!torp.active) continue;
        const prev_x = torp.x;
        const prev_y = torp.y;
        torp.x += torp.vx;
        torp.y += torp.vy;

        // Saiu da arena
        if (
          torp.x < ARENA.min_x - 30 || torp.x > ARENA.max_x + 30 ||
          torp.y < ARENA.min_y - 30 || torp.y > ARENA.max_y + 30
        ) {
          torp.active = false;
          continue;
        }

        // Bloqueado por asteroide (tag#1042: hitTest contra bg_mc.ast*.hit_mc -> removeMovieClip)
        if (segment_hits_asteroid(prev_x, prev_y, torp.x, torp.y, this.scenario, 2)) {
          torp.active = false;
          continue;
        }

        // Colisão com a primeira nave viva (exceto o atirador)
        for (const target of alive_list) {
          if (target.id === torp.shooter_id) continue;
          if (point_to_segment_dist(target.x, target.y, prev_x, prev_y, torp.x, torp.y) <= TORPEDO_HIT_RADIUS) {
            add_damage(target.id, torp.dmg);
            torp.active = false;
            break;
          }
        }
      }

      // 2e. Laser ativo no meio do turno (tag#963 pool@4918 -> pool@5524: DANOLASER=20 por frame)
      if (step >= LASER_START_STEP && step <= LASER_END_STEP) {
        const per_frame_laser = DAMAGE.laser / (LASER_END_STEP - LASER_START_STEP + 1);
        for (const shooter of alive_list) {
          const tr = trajectories.get(shooter.id);
          if (!tr || tr.arma !== WEAPONS.LASER) continue;
          for (const target of alive_list) {
            if (target.id === shooter.id) continue;
            if (point_to_segment_dist(target.x, target.y, shooter.x, shooter.y, tr.tx, tr.ty) <= SHIP_HIT_RADIUS) {
              add_damage(target.id, per_frame_laser);
            }
          }
        }
      }
    }

    // 3. Armas de fim de turno (tag#963 pool@5777: Granada, Autodestruição, EMP)
    for (const shooter of this.ships.values()) {
      if (!shooter.alive) continue;
      const tr = trajectories.get(shooter.id);
      if (!tr || tr.arma === WEAPONS.NONE) continue;

      if (tr.arma === WEAPONS.GRENADE) {
        for (const target of this.ships.values()) {
          if (!target.alive || target.id === shooter.id) continue;
          if (dist(target.x, target.y, tr.tx, tr.ty) <= GRENADE_RADIUS) {
            add_damage(target.id, DAMAGE.grenade);
          }
        }
      } else if (tr.arma === WEAPONS.AUTODESTRUCT) {
        for (const target of this.ships.values()) {
          if (!target.alive || target.id === shooter.id) continue;
          if (dist(target.x, target.y, shooter.x, shooter.y) <= AUTODESTRUCT_RADIUS) {
            add_damage(target.id, DAMAGE.autodestruct);
          }
        }
        shooter.hp = 0;
        shooter.alive = false;
      } else if (tr.arma === WEAPONS.EMP) {
        for (const target of this.ships.values()) {
          if (!target.alive || target.id === shooter.id) continue;
          if (dist(target.x, target.y, shooter.x, shooter.y) <= EMP_RADIUS) {
            target.disabled = true;
          }
        }
      }
    }

    // 4. Aplica dano acumulado e detecta mortes
    const destroyed = [];
    for (const [ship_id, dmg] of damage_acc.entries()) {
      const ship = this.ships.get(ship_id);
      if (!ship || !ship.alive) continue;
      ship.hp = Math.max(0, ship.hp - Math.round(dmg));
      if (ship.hp <= 0) {
        ship.alive = false;
        destroyed.push(ship);
      }
    }

    // 5. Checa fim de jogo
    const alive1 = this.get_team_ships(1, true).length;
    const alive2 = this.get_team_ships(2, true).length;
    let outcome = null;
    if (alive1 === 0 && alive2 === 0) {
      outcome = 'draw';
    } else if (alive1 === 0) {
      outcome = 'team2';
    } else if (alive2 === 0) {
      outcome = 'team1';
    }

    const completed_round = this.round;
    if (!outcome) {
      this.round += 1;
    }

    return {
      round: completed_round,
      destroyed,
      alive1,
      alive2,
      outcome,
    };
  }

  _apply_asteroid_collisions(alive_list, asteroid_hits, add_damage) {
    for (const ship of alive_list) {
      for (let idx = 0; idx < this.scenario.asteroids.length; idx += 1) {
        const ast = this.scenario.asteroids[idx];
        const ast_x = ast.x + ARENA.cx0;
        const ast_y = ast.y + ARENA.cy0;
        if (dist(ship.x, ship.y, ast_x, ast_y) > ASTEROID_RADIUS) {
          continue;
        }
        const key = `${ship.id}:${idx}`;
        const count = asteroid_hits.get(key) || 0;
        // Limita a 8 frames por asteroide para aproximar o hit_mc do SWF
        if (count >= 8) {
          continue;
        }
        asteroid_hits.set(key, count + 1);
        add_damage(ship.id, DAMAGE.asteroid);
      }
    }
  }
}

module.exports = {
  BattleSim,
  segment_hits_asteroid,
  GRENADE_RADIUS,
  AUTODESTRUCT_RADIUS,
  EMP_RADIUS,
  ASTEROID_RADIUS,
};
