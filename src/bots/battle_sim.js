'use strict';

const { ARENA } = require('./game_data.js');
const { BattleEngine } = require('../game-server/engine/battle_engine.js');
const { GEOMETRY_V2, get_asteroid_hit_aabb } = require('../game-server/engine/geometry.js');

const GRENADE_RADIUS = 70;
const AUTODESTRUCT_RADIUS = 95;
const EMP_RADIUS = 110;
const ASTEROID_RADIUS = 32;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function point_to_segment_dist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len_sq = dx * dx + dy * dy;
  if (len_sq === 0) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / len_sq, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function segment_hits_asteroid(ax, ay, bx, by, scenario, extra_radius = 0) {
  if (!scenario || scenario.cenario !== 1 || !Array.isArray(scenario.asteroids) || scenario.asteroids.length <= 1) {
    return false;
  }
  // Fiel ao thorvarium2.swf: somente ast1..ast(n-1) colidem (ast0 não colide)
  for (let k = 1; k < scenario.asteroids.length; k += 1) {
    const aabb = get_asteroid_hit_aabb(scenario.asteroids[k], GEOMETRY_V2);
    const cx = (aabb.xmin + aabb.xmax) / 2;
    const cy = (aabb.ymin + aabb.ymax) / 2;
    const r = Math.max(aabb.xmax - aabb.xmin, aabb.ymax - aabb.ymin) / 2 + extra_radius;
    if (point_to_segment_dist(cx, cy, ax, ay, bx, by) <= r) {
      return true;
    }
  }
  return false;
}

class BattleSim extends BattleEngine {
  constructor({ team1_choices, team2_choices }) {
    super({ team1_choices, team2_choices });
  }

  apply_turn(team1_moves, team2_moves, black_hole_destinations = null) {
    const sanitize = (moves) => moves.map((m) => {
      const ship = this.ships.get(m.ship_id);
      if (!ship || !ship.alive) return m;
      const dx = m.x - ship.x;
      const dy = m.y - ship.y;
      const d = Math.hypot(dx, dy);
      let dest_x = clamp(m.x, ARENA.min_x, ARENA.max_x);
      let dest_y = clamp(m.y, ARENA.min_y, ARENA.max_y);
      if (d > ship.speed && d > 0) {
        dest_x = clamp(ship.x + (dx / d) * ship.speed, ARENA.min_x, ARENA.max_x);
        dest_y = clamp(ship.y + (dy / d) * ship.speed, ARENA.min_y, ARENA.max_y);
      }
      return { ...m, x: dest_x, y: dest_y };
    });

    return this.resolve_turn(sanitize(team1_moves), sanitize(team2_moves), black_hole_destinations);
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
