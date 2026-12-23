'use strict';

const { parse_xml_message } = require('../shared/protocol/xml.js');

// Constantes exatas extraídas de swf/original/thorvarium2.swf
const ARENA = Object.freeze({
  cx0: 41,
  cy0: 43,
  width: 620,
  height: 470,
  min_x: 41,
  max_x: 41 + 620,
  min_y: 43,
  max_y: 43 + 470,
});

const TEAM_SIZE = 3;
const TOTAL_SHIPS = 6;
const UNIT_SPACE = 30;
const UNIT_ENERGY = 100;

const DAMAGE = Object.freeze({
  laser: 140,       // DANOLASER (20) aplicado ~7 frames durante o disparo
  torpedo: 300,     // DANOTORPEDO
  triple: 100,      // DANOTORPEDO / 3 por projétil (3 projéteis em -30°, 0°, +30°)
  grenade: 200,     // DANOGRANADA
  asteroid: 20,     // DANOASTEROIDE
  autodestruct: 800,// DANOAUTODESTRUCT
});

const WEAPONS = Object.freeze({
  NONE: 0,
  LASER: 1,
  TORPEDO: 2,
  TRIPLE_TORPEDO: 3,
  SHIELD: 4,
  CLOAK: 5,
  AUTODESTRUCT: 6,
  EMP: 7,
  GRENADE: 8,
});

const OFFENSIVE_WEAPONS = Object.freeze([
  WEAPONS.LASER,
  WEAPONS.TORPEDO,
  WEAPONS.TRIPLE_TORPEDO,
  WEAPONS.GRENADE,
]);

const SHIP_MODELS = Object.freeze({
  1: Object.freeze({ id: 1, speed: 12 * UNIT_SPACE, max_hp: 4 * UNIT_ENERGY }),
  2: Object.freeze({ id: 2, speed: 10 * UNIT_SPACE, max_hp: 6 * UNIT_ENERGY }),
  3: Object.freeze({ id: 3, speed: 8 * UNIT_SPACE, max_hp: 8 * UNIT_ENERGY }),
  4: Object.freeze({ id: 4, speed: 6 * UNIT_SPACE, max_hp: 10 * UNIT_ENERGY }),
  5: Object.freeze({ id: 5, speed: 4 * UNIT_SPACE, max_hp: 12 * UNIT_ENERGY }),
});

// Posições iniciais exatas (px1..px6, py1..py6 em tag#767 do thorvarium2.swf)
const SPAWN_POSITIONS = Object.freeze({
  1: Object.freeze({ x: ARENA.cx0 + 61, y: ARENA.cy0, team: 1, rotation: 315 }),
  2: Object.freeze({ x: ARENA.cx0, y: ARENA.cy0, team: 1, rotation: 315 }),
  3: Object.freeze({ x: ARENA.cx0, y: ARENA.cy0 + 61, team: 1, rotation: 315 }),
  4: Object.freeze({ x: ARENA.cx0 + ARENA.width - 61, y: ARENA.cx0 + ARENA.height, team: 2, rotation: 135 }),
  5: Object.freeze({ x: ARENA.cx0 + ARENA.width, y: ARENA.cy0 + ARENA.height, team: 2, rotation: 135 }),
  6: Object.freeze({ x: ARENA.cx0 + ARENA.width, y: ARENA.cx0 + ARENA.height - 61, team: 2, rotation: 135 }),
});

function rand_int(min, max, rng = Math.random) {
  return min + Math.floor(rng() * (max - min + 1));
}

function is_in_spawn_corner(x, y) {
  const top_left = x <= 150 && y <= 150;
  const bottom_right = x >= ARENA.width - 90 - 150 && y >= ARENA.height - 90 - 150;
  return top_left || bottom_right;
}

function generate_black_hole_destinations(rng = Math.random) {
  const dests = {};
  for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
    dests[`pbx${i}`] = rand_int(ARENA.min_x + 30, ARENA.max_x - 30, rng);
    dests[`pby${i}`] = rand_int(ARENA.min_y + 30, ARENA.max_y - 30, rng);
  }
  return dests;
}

function generate_scenario(cenario = 0, rng = Math.random) {
  if (cenario === 1) {
    const nasteroides = rand_int(2, 5, rng);
    const asteroids = [];
    for (let j = 0; j < nasteroides; j += 1) {
      let x = 0;
      let y = 0;
      for (let tries = 0; tries < 50; tries += 1) {
        x = rand_int(0, ARENA.width - 91, rng);
        y = rand_int(0, ARENA.height - 91, rng);
        if (!is_in_spawn_corner(x, y)) break;
      }
      asteroids.push({ x, y, frame: rand_int(1, 5, rng) });
    }
    return { cenario: 1, asteroids, black_hole: null };
  }

  if (cenario === 2) {
    let bnx = 300;
    let bny = 200;
    for (let tries = 0; tries < 50; tries += 1) {
      bnx = rand_int(0, ARENA.width - 91, rng);
      bny = rand_int(0, ARENA.height - 91, rng);
      if (!is_in_spawn_corner(bnx, bny)) break;
    }
    return {
      cenario: 2,
      asteroids: [],
      black_hole: { x: bnx, y: bny, destinations: generate_black_hole_destinations(rng) },
    };
  }

  return { cenario: 0, asteroids: [], black_hole: null };
}

function build_choices_xml({ equipe, raca, scenario, ships }) {
  const parts = [
    `<choices equipe="${equipe}" raca="${raca}" cenario="${scenario.cenario}"`,
  ];

  if (scenario.cenario === 2 && scenario.black_hole) {
    parts.push(` bnx="${scenario.black_hole.x}" bny="${scenario.black_hole.y}"`);
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      parts.push(` pbx${i}="${scenario.black_hole.destinations[`pbx${i}`]}"`);
      parts.push(` pby${i}="${scenario.black_hole.destinations[`pby${i}`]}"`);
    }
  } else if (scenario.cenario === 1 && Array.isArray(scenario.asteroids)) {
    parts.push(` nasteroides="${scenario.asteroids.length}"`);
    scenario.asteroids.forEach((ast, j) => {
      parts.push(` astx${j}="${ast.x}" asty${j}="${ast.y}" astf${j}="${ast.frame}"`);
    });
  }

  parts.push(` n1="${ships[0].model}" n2="${ships[1].model}" n3="${ships[2].model}"`);
  parts.push(` n1a1="${ships[0].arma1}" n1a2="${ships[0].arma2}"`);
  parts.push(` n2a1="${ships[1].arma1}" n2a2="${ships[1].arma2}"`);
  parts.push(` n3a1="${ships[2].arma1}" n3a2="${ships[2].arma2}"`);
  parts.push(' />');

  return parts.join('');
}

function parse_choices_xml(xml_str) {
  const parsed = parse_xml_message(xml_str);
  if (!parsed.ok || !parsed.root.choices || !parsed.root.choices[0] || !parsed.root.choices[0].$) {
    return null;
  }
  const a = parsed.root.choices[0].$;
  const equipe = Number.parseInt(a.equipe, 10);
  const raca = Number.parseInt(a.raca, 10) || 1;
  const cenario = Number.parseInt(a.cenario, 10) || 0;

  const ships = [1, 2, 3].map((k) => ({
    model: Math.min(5, Math.max(1, Number.parseInt(a[`n${k}`], 10) || 3)),
    arma1: Math.min(8, Math.max(1, Number.parseInt(a[`n${k}a1`], 10) || 1)),
    arma2: Math.min(8, Math.max(1, Number.parseInt(a[`n${k}a2`], 10) || 2)),
  }));

  let scenario = { cenario, asteroids: [], black_hole: null };
  if (cenario === 1) {
    const n = Number.parseInt(a.nasteroides, 10) || 0;
    const asteroids = [];
    for (let j = 0; j < n; j += 1) {
      asteroids.push({
        x: Number.parseFloat(a[`astx${j}`]) || 0,
        y: Number.parseFloat(a[`asty${j}`]) || 0,
        frame: Number.parseInt(a[`astf${j}`], 10) || 1,
      });
    }
    scenario = { cenario: 1, asteroids, black_hole: null };
  } else if (cenario === 2) {
    const destinations = {};
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      destinations[`pbx${i}`] = Number.parseFloat(a[`pbx${i}`]) || 300;
      destinations[`pby${i}`] = Number.parseFloat(a[`pby${i}`]) || 250;
    }
    scenario = {
      cenario: 2,
      asteroids: [],
      black_hole: {
        x: Number.parseFloat(a.bnx) || 300,
        y: Number.parseFloat(a.bny) || 250,
        destinations,
      },
    };
  }

  return { equipe, raca, scenario, ships };
}

function build_moves_xml({ player, moves, black_hole_destinations = null }) {
  const parts = [`<jogada player="${player}"`];
  for (const m of moves) {
    const i = m.ship_id;
    parts.push(` X${i}="${Math.round(m.x)}"`);
    parts.push(` Y${i}="${Math.round(m.y)}"`);
    parts.push(` R${i}="${Math.round(m.rotation)}"`);
    parts.push(` arma${i}="${m.arma}"`);
    parts.push(` tX${i}="${Math.round(m.tx)}"`);
    parts.push(` tY${i}="${Math.round(m.ty)}"`);
  }
  if (black_hole_destinations && player === 1) {
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      parts.push(` pbx${i}="${Math.round(black_hole_destinations[`pbx${i}`])}"`);
      parts.push(` pby${i}="${Math.round(black_hole_destinations[`pby${i}`])}"`);
    }
  }
  parts.push(' />');
  return parts.join('');
}

function parse_moves_xml(xml_str) {
  const parsed = parse_xml_message(xml_str);
  if (!parsed.ok || !parsed.root.jogada || !parsed.root.jogada[0] || !parsed.root.jogada[0].$) {
    return null;
  }
  const a = parsed.root.jogada[0].$;
  const player = Number.parseInt(a.player, 10);
  if (player !== 1 && player !== 2) return null;

  const offset = (player - 1) * TEAM_SIZE;
  const moves = [];
  for (let k = 1; k <= TEAM_SIZE; k += 1) {
    const i = offset + k;
    moves.push({
      ship_id: i,
      x: Number.parseFloat(a[`X${i}`]) || 0,
      y: Number.parseFloat(a[`Y${i}`]) || 0,
      rotation: Number.parseFloat(a[`R${i}`]) || 0,
      arma: Number.parseInt(a[`arma${i}`], 10) || 0,
      tx: Number.parseFloat(a[`tX${i}`]) || 0,
      ty: Number.parseFloat(a[`tY${i}`]) || 0,
    });
  }

  let black_hole_destinations = null;
  if (a.pbx1 !== undefined) {
    black_hole_destinations = {};
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      black_hole_destinations[`pbx${i}`] = Number.parseFloat(a[`pbx${i}`]) || 300;
      black_hole_destinations[`pby${i}`] = Number.parseFloat(a[`pby${i}`]) || 250;
    }
  }

  return { player, moves, black_hole_destinations };
}

module.exports = {
  ARENA,
  TEAM_SIZE,
  TOTAL_SHIPS,
  DAMAGE,
  WEAPONS,
  OFFENSIVE_WEAPONS,
  SHIP_MODELS,
  SPAWN_POSITIONS,
  generate_scenario,
  generate_black_hole_destinations,
  build_choices_xml,
  parse_choices_xml,
  build_moves_xml,
  parse_moves_xml,
};
