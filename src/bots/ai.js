'use strict';

const {
  ARENA,
  WEAPONS,
  generate_scenario,
} = require('./game_data.js');
const {
  segment_hits_asteroid,
  GRENADE_RADIUS,
  AUTODESTRUCT_RADIUS,
  EMP_RADIUS,
} = require('./battle_sim.js');

const DIFFICULTIES = Object.freeze(['facil', 'medio', 'dificil']);

// Composições táticas variadas para evitar previsibilidade entre partidas
const MEDIUM_LOADOUTS = Object.freeze([
  [
    { model: 2, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
    { model: 3, arma1: WEAPONS.TRIPLE_TORPEDO, arma2: WEAPONS.GRENADE },
    { model: 4, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.SHIELD },
  ],
  [
    { model: 2, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.CLOAK },
    { model: 3, arma1: WEAPONS.GRENADE, arma2: WEAPONS.SHIELD },
    { model: 4, arma1: WEAPONS.LASER, arma2: WEAPONS.EMP },
  ],
  [
    { model: 3, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.TRIPLE_TORPEDO },
    { model: 3, arma1: WEAPONS.GRENADE, arma2: WEAPONS.LASER },
    { model: 5, arma1: WEAPONS.SHIELD, arma2: WEAPONS.TORPEDO },
  ],
]);

const HARD_LOADOUTS = Object.freeze([
  // Artilharia pesada (Torpedo + Granada + Escudo)
  [
    { model: 3, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.GRENADE },
    { model: 4, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.SHIELD },
    { model: 5, arma1: WEAPONS.GRENADE, arma2: WEAPONS.TRIPLE_TORPEDO },
  ],
  // Controle tático (EMP + Torpedo + Granada)
  [
    { model: 2, arma1: WEAPONS.EMP, arma2: WEAPONS.TORPEDO },
    { model: 4, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.GRENADE },
    { model: 5, arma1: WEAPONS.GRENADE, arma2: WEAPONS.SHIELD },
  ],
  // Furtivo e pressão (Cloak + Granada + Torpedo)
  [
    { model: 2, arma1: WEAPONS.CLOAK, arma2: WEAPONS.GRENADE },
    { model: 3, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.GRENADE },
    { model: 5, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.SHIELD },
  ],
  // Tanque kamikaze (Autodestruição como último recurso + Torpedo/Granada)
  [
    { model: 3, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.AUTODESTRUCT },
    { model: 4, arma1: WEAPONS.GRENADE, arma2: WEAPONS.TORPEDO },
    { model: 5, arma1: WEAPONS.SHIELD, arma2: WEAPONS.GRENADE },
  ],
]);

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function dist(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function pick_random(arr, rng) {
  return arr[Math.floor(rng() * arr.length)];
}

function choose_loadout(difficulty = 'medio', equipe = 2, rng = Math.random) {
  const raca = rng() < 0.5 ? 1 : 2;
  const cenario = equipe === 2 ? pick_random([0, 0, 1, 2], rng) : 0;
  const scenario = generate_scenario(cenario, rng);

  let ships;
  if (difficulty === 'facil') {
    const simple_weapons = [WEAPONS.LASER, WEAPONS.TORPEDO, WEAPONS.TRIPLE_TORPEDO, WEAPONS.SHIELD];
    ships = [0, 1, 2].map(() => {
      const a1 = pick_random(simple_weapons, rng);
      let a2 = pick_random(simple_weapons, rng);
      if (a2 === a1) {
        a2 = a1 === WEAPONS.LASER ? WEAPONS.TORPEDO : WEAPONS.LASER;
      }
      return {
        model: 1 + Math.floor(rng() * 5),
        arma1: a1,
        arma2: a2,
      };
    });
  } else if (difficulty === 'dificil') {
    ships = pick_random(HARD_LOADOUTS, rng).map((s) => ({ ...s }));
  } else {
    ships = pick_random(MEDIUM_LOADOUTS, rng).map((s) => ({ ...s }));
  }

  return { equipe, raca, scenario, ships };
}

function paths_too_close(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1, min_dist = 48) {
  for (let s = 1; s <= 8; s += 1) {
    const f = s / 8;
    const ax = ax0 + (ax1 - ax0) * f;
    const ay = ay0 + (ay1 - ay0) * f;
    const bx = bx0 + (bx1 - bx0) * f;
    const by = by0 + (by1 - by0) * f;
    if (dist(ax, ay, bx, by) < min_dist) return true;
  }
  return false;
}

function enemies_have_aoe(enemies) {
  return enemies.some(
    (e) =>
      e.arma1 === WEAPONS.GRENADE ||
      e.arma2 === WEAPONS.GRENADE ||
      e.arma1 === WEAPONS.EMP ||
      e.arma2 === WEAPONS.EMP
  );
}

function hazard_penalty(ship, x, y, scenario, planned_allies, anti_aoe_spacing) {
  let score = 0;

  // Evita bordas extremas
  const margin = 35;
  if (x < ARENA.min_x + margin || x > ARENA.max_x - margin) {
    score += 25;
  }
  if (y < ARENA.min_y + margin || y > ARENA.max_y - margin) {
    score += 25;
  }

  // Evita colidir com aliadas e mantém espaçamento anti-granada/EMP
  const safe_ally_dist = anti_aoe_spacing ? GRENADE_RADIUS + 25 : 60;
  for (const ally of planned_allies) {
    const d = dist(x, y, ally.x, ally.y);
    if (d < safe_ally_dist) {
      score += (safe_ally_dist - d) * (anti_aoe_spacing ? 6 : 8);
    }
    if (paths_too_close(ship.x, ship.y, x, y, ally.x0, ally.y0, ally.x, ally.y, 48)) {
      score += 500;
    }
  }

  // Evita asteroides (tanto no destino quanto no trajeto)
  if (scenario.cenario === 1) {
    for (const ast of scenario.asteroids) {
      const cx = ast.x + ARENA.cx0;
      const cy = ast.y + ARENA.cy0;
      const d = dist(x, y, cx, cy);
      if (d < 70) {
        score += (70 - d) * 6;
      }
    }
    if (segment_hits_asteroid(ship.x, ship.y, x, y, scenario, 8)) {
      score += 400;
    }
  }

  // Evita buraco negro
  if (scenario.cenario === 2 && scenario.black_hole) {
    const d = dist(x, y, scenario.black_hole.x + ARENA.cx0, scenario.black_hole.y + ARENA.cy0);
    if (d < 85) {
      score += (85 - d) * 6;
    }
  }

  return score;
}

function select_team_focus_target(my_ships, enemies) {
  const visible = enemies.filter((e) => !e.cloaked);
  const pool = visible.length > 0 ? visible : enemies;
  if (pool.length === 0) return null;

  // Centro médio da esquadra aliada para desempatar por proximidade coletiva
  const avg_x = my_ships.reduce((sum, s) => sum + s.x, 0) / Math.max(1, my_ships.length);
  const avg_y = my_ships.reduce((sum, s) => sum + s.y, 0) / Math.max(1, my_ships.length);

  return [...pool].sort((a, b) => {
    const score_a = a.hp + dist(avg_x, avg_y, a.x, a.y) * 0.35;
    const score_b = b.hp + dist(avg_x, avg_y, b.x, b.y) * 0.35;
    return score_a - score_b;
  })[0];
}

function select_target(ship, enemies, difficulty, focus_target, scenario, rng) {
  const visible = enemies.filter((e) => !e.cloaked);
  const pool = visible.length > 0 ? visible : enemies;
  if (pool.length === 0) return null;

  if (difficulty === 'facil') {
    return pick_random(pool, rng);
  }

  if (difficulty === 'dificil') {
    // Focus fire coordenado: prioriza o alvo principal da equipe se não estiver bloqueado por asteroide
    if (focus_target && pool.includes(focus_target)) {
      const has_grenade = ship.arma1 === WEAPONS.GRENADE || ship.arma2 === WEAPONS.GRENADE;
      const blocked = segment_hits_asteroid(ship.x, ship.y, focus_target.x, focus_target.y, scenario, 4);
      if (!blocked || has_grenade) {
        return focus_target;
      }
    }

    return [...pool].sort((a, b) => {
      const blk_a = segment_hits_asteroid(ship.x, ship.y, a.x, a.y, scenario, 4) ? 200 : 0;
      const blk_b = segment_hits_asteroid(ship.x, ship.y, b.x, b.y, scenario, 4) ? 200 : 0;
      const score_a = a.hp + dist(ship.x, ship.y, a.x, a.y) * 0.4 + blk_a;
      const score_b = b.hp + dist(ship.x, ship.y, b.x, b.y) * 0.4 + blk_b;
      return score_a - score_b;
    })[0];
  }

  // medio: alvo vivo mais próximo
  return [...pool].sort((a, b) => dist(ship.x, ship.y, a.x, a.y) - dist(ship.x, ship.y, b.x, b.y))[0];
}

function choose_destination(ship, target, enemies, sim, difficulty, planned_allies, rng) {
  const max_step = ship.speed * (difficulty === 'facil' ? 0.65 : 0.88);
  const anti_aoe = difficulty !== 'facil' && enemies_have_aoe(enemies);

  if (difficulty === 'facil') {
    for (let tries = 0; tries < 8; tries += 1) {
      const angle = target
        ? Math.atan2(target.y - ship.y, target.x - ship.x) + (rng() - 0.5) * 1.8
        : rng() * Math.PI * 2;
      const step = max_step * (0.35 + rng() * 0.65);
      const cx = clamp(ship.x + Math.cos(angle) * step, ARENA.min_x + 25, ARENA.max_x - 25);
      const cy = clamp(ship.y + Math.sin(angle) * step, ARENA.min_y + 25, ARENA.max_y - 25);
      const hits_ally = planned_allies.some((a) =>
        paths_too_close(ship.x, ship.y, cx, cy, a.x0, a.y0, a.x, a.y, 48)
      );
      if (!hits_ally || tries === 7) {
        return { x: cx, y: cy };
      }
    }
  }

  // Se nave difícil tem EMP ou Autodestruição e está em condição de usar, aproxima do alvo
  const wants_close =
    difficulty === 'dificil' &&
    ((ship.arma1 === WEAPONS.EMP || ship.arma2 === WEAPONS.EMP) ||
      ((ship.arma1 === WEAPONS.AUTODESTRUCT || ship.arma2 === WEAPONS.AUTODESTRUCT) &&
        ship.hp <= ship.max_hp * 0.28));

  let ideal_dist = 220;
  if (wants_close) {
    ideal_dist = 75;
  } else if (difficulty === 'dificil') {
    ideal_dist = 185;
  }
  let best = { x: ship.x, y: ship.y, cost: Infinity };

  for (let k = 0; k < 16; k += 1) {
    const angle = (Math.PI * 2 * k) / 16 + (rng() - 0.5) * 0.15;
    const step = max_step * (0.55 + rng() * 0.42);
    const cx = clamp(ship.x + Math.cos(angle) * step, ARENA.min_x + 25, ARENA.max_x - 25);
    const cy = clamp(ship.y + Math.sin(angle) * step, ARENA.min_y + 25, ARENA.max_y - 25);

    let cost = hazard_penalty(ship, cx, cy, sim.scenario, planned_allies, anti_aoe);
    if (target) {
      const d = dist(cx, cy, target.x, target.y);
      cost += Math.abs(d - ideal_dist) * 0.5;
      // Evita colisão acidental com nave inimiga mais resistente
      if (d < 55 && target.max_hp >= ship.hp) {
        cost += 250;
      }
      // No difícil, prefere posições com linha de tiro livre para o próximo turno
      if (difficulty === 'dificil' && segment_hits_asteroid(cx, cy, target.x, target.y, sim.scenario, 4)) {
        cost += 45;
      }
    }

    if (cost < best.cost) {
      best = { x: cx, y: cy, cost };
    }
  }

  return { x: best.x, y: best.y };
}

function choose_weapon_and_aim(ship, dest, target, enemies, scenario, difficulty, rng) {
  if (!target) {
    return { arma: WEAPONS.NONE, tx: dest.x, ty: dest.y };
  }

  const available = [ship.arma1, ship.arma2].filter((a) => {
    if (a === WEAPONS.CLOAK && !ship.can_cloak) return false;
    return a >= 1 && a <= 8;
  });

  // Previsão de movimento proporcional à distância (torpedo viaja a 10 px/frame em ~50 frames)
  let aim_x = target.x;
  let aim_y = target.y;
  if (difficulty === 'dificil') {
    const vx = target.x - target.prev_x;
    const vy = target.y - target.prev_y;
    const d_to_target = dist(ship.x, ship.y, target.x, target.y);
    const lead = clamp(d_to_target / 500, 0.25, 0.65);
    aim_x = clamp(target.x + vx * lead, ARENA.min_x, ARENA.max_x);
    aim_y = clamp(target.y + vy * lead, ARENA.min_y, ARENA.max_y);
  } else if (difficulty === 'medio') {
    const vx = target.x - target.prev_x;
    const vy = target.y - target.prev_y;
    aim_x = clamp(target.x + vx * 0.2, ARENA.min_x, ARENA.max_x);
    aim_y = clamp(target.y + vy * 0.2, ARENA.min_y, ARENA.max_y);
  }

  // Ruído de mira por dificuldade (em pixels)
  let jitter = 3;
  if (difficulty === 'facil') {
    jitter = 80;
  } else if (difficulty === 'medio') {
    jitter = 20;
  }
  aim_x = clamp(aim_x + (rng() - 0.5) * 2 * jitter, ARENA.min_x, ARENA.max_x);
  aim_y = clamp(aim_y + (rng() - 0.5) * 2 * jitter, ARENA.min_y, ARENA.max_y);

  if (difficulty === 'facil') {
    const arma = available.length > 0 ? pick_random(available, rng) : WEAPONS.NONE;
    return { arma, tx: aim_x, ty: aim_y };
  }

  // Autodestruição como último recurso se HP crítico e inimigo dentro do raio no destino
  if (
    difficulty === 'dificil' &&
    ship.hp <= ship.max_hp * 0.28 &&
    available.includes(WEAPONS.AUTODESTRUCT)
  ) {
    const victims = enemies.filter((e) => dist(dest.x, dest.y, e.x, e.y) <= AUTODESTRUCT_RADIUS);
    if (victims.length >= 1) {
      return { arma: WEAPONS.AUTODESTRUCT, tx: dest.x, ty: dest.y };
    }
  }

  // EMP se houver inimigo próximo do destino final
  if (available.includes(WEAPONS.EMP)) {
    const in_emp_range = enemies.filter((e) => !e.disabled && dist(dest.x, dest.y, e.x, e.y) <= EMP_RADIUS);
    if (in_emp_range.length >= 1) {
      return { arma: WEAPONS.EMP, tx: dest.x, ty: dest.y };
    }
  }

  // Invisibilidade (Cloak) para escapar/reposicionar quando ferida
  if (available.includes(WEAPONS.CLOAK) && ship.hp <= ship.max_hp * 0.45 && rng() < 0.65) {
    return { arma: WEAPONS.CLOAK, tx: dest.x, ty: dest.y };
  }

  // Escudo quando vida crítica e disponível
  if (difficulty === 'dificil' && ship.hp <= ship.max_hp * 0.35 && available.includes(WEAPONS.SHIELD) && rng() < 0.55) {
    return { arma: WEAPONS.SHIELD, tx: dest.x, ty: dest.y };
  }

  // Checa se linha de tiro de torpedo está bloqueada por asteroide
  const torpedo_blocked = segment_hits_asteroid(ship.x, ship.y, aim_x, aim_y, scenario, 4);

  // Granada se 2+ inimigos agrupados OU se torpedo está bloqueado por asteroide
  if (available.includes(WEAPONS.GRENADE)) {
    const clustered = enemies.filter((e) => dist(e.x, e.y, aim_x, aim_y) <= GRENADE_RADIUS).length;
    if (clustered >= 2 || torpedo_blocked || !available.includes(WEAPONS.TORPEDO)) {
      return { arma: WEAPONS.GRENADE, tx: aim_x, ty: aim_y };
    }
  }

  // Prioridade ofensiva respeitando bloqueio de asteroide
  const priority = torpedo_blocked
    ? [WEAPONS.GRENADE, WEAPONS.LASER, WEAPONS.TRIPLE_TORPEDO, WEAPONS.TORPEDO, WEAPONS.SHIELD, WEAPONS.CLOAK]
    : [WEAPONS.TORPEDO, WEAPONS.GRENADE, WEAPONS.LASER, WEAPONS.TRIPLE_TORPEDO, WEAPONS.EMP, WEAPONS.SHIELD, WEAPONS.CLOAK];

  for (const w of priority) {
    if (available.includes(w)) {
      return { arma: w, tx: aim_x, ty: aim_y };
    }
  }

  return { arma: available[0] || WEAPONS.NONE, tx: aim_x, ty: aim_y };
}

function plan_turn(sim, team, difficulty = 'medio', rng = Math.random) {
  const my_ships = sim.get_team_ships(team, false);
  const alive_allies = my_ships.filter((s) => s.alive);
  const enemies = sim.get_enemy_ships(team, true);
  const focus_target = difficulty === 'dificil' ? select_team_focus_target(alive_allies, enemies) : null;
  const planned_allies = [];
  const moves = [];

  for (const ship of my_ships) {
    if (!ship.alive || ship.disabled) {
      moves.push({
        ship_id: ship.id,
        x: Math.round(ship.x),
        y: Math.round(ship.y),
        rotation: ship.rotation,
        arma: WEAPONS.NONE,
        tx: Math.round(ship.x),
        ty: Math.round(ship.y),
      });
      continue;
    }

    const target = select_target(ship, enemies, difficulty, focus_target, sim.scenario, rng);
    const dest = choose_destination(ship, target, enemies, sim, difficulty, planned_allies, rng);
    planned_allies.push({ x0: ship.x, y0: ship.y, x: dest.x, y: dest.y });

    const dx = dest.x - ship.x;
    const dy = dest.y - ship.y;
    // No sprite do Thorvarium 2, 0° aponta para baixo (+90° no atan2)
    const rotation = Math.hypot(dx, dy) > 1
      ? Math.round((Math.atan2(dy, dx) * 180) / Math.PI - 90)
      : ship.rotation;

    const { arma, tx, ty } = choose_weapon_and_aim(ship, dest, target, enemies, sim.scenario, difficulty, rng);

    moves.push({
      ship_id: ship.id,
      x: Math.round(dest.x),
      y: Math.round(dest.y),
      rotation,
      arma,
      tx: Math.round(tx),
      ty: Math.round(ty),
    });
  }

  return moves;
}

module.exports = {
  DIFFICULTIES,
  choose_loadout,
  plan_turn,
};
