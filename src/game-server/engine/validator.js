'use strict';

const { parse_xml_message } = require('../../shared/protocol/xml.js');
const {
  ARENA,
  TEAM_SIZE,
  TOTAL_SHIPS,
  WEAPONS,
} = require('../../bots/game_data.js');

const MAX_ASTEROIDS = 12;
const MOVE_TOLERANCE_PX = 3; // tolerância para arredondamento de pixel/drag no Flash
const CARRYOVER_TOLERANCE_PX = 0.5; // tolerância para reenvio de destinoX/destinoY do turno anterior pelo SWF
const HARD_ARENA_MARGIN_PX = 25; // fora disso é impossível via drag normal no Flash
const HARD_SPEED_MULTIPLIER = 1.5;
const HARD_SPEED_BUFFER_PX = 30;

function is_carryover_pos(ship, x, y) {
  return (
    ship &&
    ship.last_dest_x !== undefined &&
    ship.last_dest_y !== undefined &&
    Math.hypot(x - ship.last_dest_x, y - ship.last_dest_y) <= CARRYOVER_TOLERANCE_PX
  );
}

function parse_int_strict(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function parse_num_strict(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) ? n : null;
}

function is_in_arena(x, y, margin = 5) {
  return (
    x >= ARENA.min_x - margin &&
    x <= ARENA.max_x + margin &&
    y >= ARENA.min_y - margin &&
    y <= ARENA.max_y + margin
  );
}

/**
 * Valida rigorosamente um payload XML `<choices ... />` de `thorvarium2.swf` (v2)
 * ou `thorvarium1.2.swf` / `thorvarium1.3.swf` (v1).
 */
function validate_choices(raw_xml, { expected_team, version = 'v2' } = {}) {
  const parsed = parse_xml_message(raw_xml);
  if (!parsed.ok || !parsed.root.choices || !parsed.root.choices[0] || !parsed.root.choices[0].$) {
    return { ok: false, code: 'invalid_choices_xml', reason: 'XML de <choices> malformado.' };
  }

  const is_v1 = version === 'v1';
  const max_weapon = is_v1 ? 6 : 8;
  const a = parsed.root.choices[0].$;
  const equipe = parse_int_strict(a.equipe);
  if (equipe !== 1 && equipe !== 2) {
    return { ok: false, code: 'invalid_team', reason: 'Atributo equipe inválido em <choices>.' };
  }
  if (expected_team !== undefined && equipe !== expected_team) {
    return {
      ok: false,
      code: 'team_mismatch',
      reason: `Equipe informada (${equipe}) não corresponde à equipe esperada (${expected_team}).`,
    };
  }

  const raca = is_v1 && a.raca === undefined ? 1 : parse_int_strict(a.raca);
  if (raca === null || raca < 1 || raca > 4) {
    return { ok: false, code: 'invalid_race', reason: 'Atributo raca fora do intervalo permitido (1..4).' };
  }

  const cenario = a.cenario === undefined ? 0 : parse_int_strict(a.cenario);
  if (cenario === null || cenario < 0 || cenario > (is_v1 ? 0 : 2)) {
    return { ok: false, code: 'invalid_scenario', reason: is_v1 ? 'Cenário não suportado na versão 1.x.' : 'Cenário inválido (esperado 0, 1 ou 2).' };
  }

  const ships = [];
  for (let k = 1; k <= TEAM_SIZE; k += 1) {
    const model = parse_int_strict(a[`n${k}`]);
    if (model === null || model < 1 || model > 5) {
      return { ok: false, code: 'invalid_ship_model', reason: `Modelo de nave n${k} inválido (esperado 1..5).` };
    }
    const arma1 = parse_int_strict(a[`n${k}a1`]);
    const arma2 = parse_int_strict(a[`n${k}a2`]);
    if (arma1 === null || arma1 < 1 || arma1 > max_weapon || arma2 === null || arma2 < 1 || arma2 > max_weapon) {
      return { ok: false, code: 'invalid_weapon', reason: `Armas da nave ${k} fora do intervalo permitido (1..${max_weapon}).` };
    }
    ships.push({ model, arma1, arma2 });
  }

  let scenario = { cenario, asteroids: [], black_hole: null };
  if (cenario === 1) {
    const nasteroides = parse_int_strict(a.nasteroides);
    if (nasteroides === null || nasteroides < 0 || nasteroides > MAX_ASTEROIDS) {
      return { ok: false, code: 'invalid_asteroids', reason: 'Número de asteroides inválido.' };
    }
    const asteroids = [];
    for (let j = 0; j < nasteroides; j += 1) {
      const x = parse_num_strict(a[`astx${j}`]);
      const y = parse_num_strict(a[`asty${j}`]);
      const frame = parse_int_strict(a[`astf${j}`]);
      if (x === null || y === null || frame === null || frame < 1 || frame > 5) {
        return { ok: false, code: 'invalid_asteroid_attr', reason: `Atributos inválidos no asteroide ${j}.` };
      }
      if (x < -100 || x > ARENA.max_x + 100 || y < -100 || y > ARENA.max_y + 100) {
        return { ok: false, code: 'asteroid_out_of_bounds', reason: `Asteroide ${j} fora dos limites da arena.` };
      }
      asteroids.push({ x, y, frame });
    }
    scenario = { cenario: 1, asteroids, black_hole: null };
  } else if (cenario === 2) {
    const bnx = parse_num_strict(a.bnx);
    const bny = parse_num_strict(a.bny);
    if (bnx === null || bny === null || bnx < -100 || bnx > ARENA.max_x + 100 || bny < -100 || bny > ARENA.max_y + 100) {
      return { ok: false, code: 'invalid_black_hole', reason: 'Coordenadas do buraco negro inválidas.' };
    }
    const destinations = {};
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      const pbx = parse_num_strict(a[`pbx${i}`]);
      const pby = parse_num_strict(a[`pby${i}`]);
      if (pbx === null || pby === null || !is_in_arena(pbx, pby, 50)) {
        return { ok: false, code: 'invalid_black_hole_dest', reason: `Destino pbx${i}/pby${i} do buraco negro inválido.` };
      }
      destinations[`pbx${i}`] = pbx;
      destinations[`pby${i}`] = pby;
    }
    scenario = { cenario: 2, asteroids: [], black_hole: { x: bnx, y: bny, destinations } };
  }

  return {
    ok: true,
    data: { equipe, raca, scenario, ships },
  };
}

/**
 * Valida rigorosamente um payload XML `<jogada ... />` contra o estado atual do BattleEngine.
 */
function validate_moves(raw_xml, { expected_team, engine = null, version = 'v2' } = {}) {
  const parsed = parse_xml_message(raw_xml);
  if (!parsed.ok || !parsed.root.jogada || !parsed.root.jogada[0] || !parsed.root.jogada[0].$) {
    return { ok: false, code: 'invalid_moves_xml', reason: 'XML de <jogada> malformado.' };
  }

  const max_weapon = version === 'v1' ? 6 : 8;
  const a = parsed.root.jogada[0].$;
  const player = parse_int_strict(a.player);
  if (player !== 1 && player !== 2) {
    return { ok: false, code: 'invalid_player', reason: 'Atributo player inválido em <jogada>.' };
  }
  if (expected_team !== undefined && player !== expected_team) {
    return {
      ok: false,
      code: 'player_mismatch',
      reason: `Jogador informado (${player}) não corresponde à equipe esperada (${expected_team}).`,
    };
  }

  const offset = (player - 1) * TEAM_SIZE;
  const moves = [];

  for (let k = 1; k <= TEAM_SIZE; k += 1) {
    const i = offset + k;
    const ship = engine ? engine.ships.get(i) : null;

    // Se a nave já está morta, o cliente SWF pode omitir atributos ou enviar undefined/0
    if (ship && !ship.alive) {
      moves.push({
        ship_id: i,
        x: ship.x,
        y: ship.y,
        rotation: ship.rotation,
        arma: WEAPONS.NONE,
        tx: 0,
        ty: 0,
      });
      continue;
    }

    const x = parse_num_strict(a[`X${i}`]);
    const y = parse_num_strict(a[`Y${i}`]);
    const rotation = parse_num_strict(a[`R${i}`]);
    const arma = a[`arma${i}`] === undefined || a[`arma${i}`] === '' ? 0 : parse_int_strict(a[`arma${i}`]);
    const tx = a[`tX${i}`] === undefined || a[`tX${i}`] === '' ? 0 : parse_num_strict(a[`tX${i}`]);
    const ty = a[`tY${i}`] === undefined || a[`tY${i}`] === '' ? 0 : parse_num_strict(a[`tY${i}`]);

    if (x === null || y === null || rotation === null || arma === null || tx === null || ty === null) {
      return { ok: false, code: 'invalid_move_attr', reason: `Atributos numéricos inválidos para a nave ${i}.` };
    }

    if (arma < 0 || arma > max_weapon) {
      return { ok: false, code: 'invalid_weapon', reason: `Arma inválida (${arma}) na nave ${i}.` };
    }

    if (!is_in_arena(x, y, 5)) {
      const severity = is_in_arena(x, y, HARD_ARENA_MARGIN_PX) ? 'soft' : 'hard';
      return {
        ok: false,
        severity,
        code: 'out_of_arena',
        reason: `Destino (${x}, ${y}) da nave ${i} está fora da arena.`,
      };
    }

    if (ship) {
      const carryover_pos = is_carryover_pos(ship, x, y);

      // Invariante pura (independente de física/EMP): arma precisa estar equipada na nave
      if (arma !== WEAPONS.NONE && arma !== ship.arma1 && arma !== ship.arma2) {
        return {
          ok: false,
          severity: 'hard',
          code: 'unequipped_weapon',
          reason: `Nave ${i} tentou usar arma ${arma} não equipada (${ship.arma1}/${ship.arma2}).`,
        };
      }

      // Invariante de teleporte grosseiro (mesmo sob EMP ou desync leve)
      const dist = Math.hypot(x - ship.x, y - ship.y);
      if (dist > ship.speed * HARD_SPEED_MULTIPLIER + HARD_SPEED_BUFFER_PX && !carryover_pos) {
        return {
          ok: false,
          severity: 'hard',
          code: 'speed_exceeded',
          reason: `Nave ${i} excedeu drasticamente o limite de movimento (${Math.round(dist)}px > ${ship.speed}px; pos=(${ship.x},${ship.y}), dest=(${x},${y})).`,
        };
      }

      if (ship.disabled) {
        const moved = dist;
        // No SWF original, novoRound() não zera nave.destinoX/destinoY/arma; com 49/50 ticks + Twips
        // (ou após teleporte de buraco negro), o cliente honesto reenvia (last_dest_x, last_dest_y)
        // e arma=0 (clicou "Não atirar") ou arma=last_arma (não clicou na nave).
        const pos_allowed = moved <= MOVE_TOLERANCE_PX || carryover_pos;
        const arma_allowed = arma === WEAPONS.NONE || (ship.last_arma !== undefined && arma === ship.last_arma);
        if (!pos_allowed || !arma_allowed) {
          // Depende de hitTest de EMP entre clientes -> 'soft' no modo balanced, 'hard' no modo strict
          return {
            ok: false,
            severity: 'soft',
            code: 'disabled_ship_acted',
            reason: `Nave ${i} está desabilitada por EMP e não pode se mover ou atacar neste turno (pos=(${ship.x},${ship.y}), dest=(${x},${y}), last_dest=(${ship.last_dest_x},${ship.last_dest_y}), arma=${arma}, last_arma=${ship.last_arma}).`,
          };
        }
      } else {
        if (dist > ship.speed + MOVE_TOLERANCE_PX && !carryover_pos) {
          return {
            ok: false,
            severity: 'soft',
            code: 'speed_exceeded',
            reason: `Nave ${i} excedeu o limite de movimento (${Math.round(dist)}px > ${ship.speed}px; pos=(${ship.x},${ship.y}), dest=(${x},${y})).`,
          };
        }

        if (arma === WEAPONS.CLOAK && !ship.can_cloak) {
          // Se o timer estourou sem o jogador clicar na nave, o SWF reenvia (last_dest, arma=5)
          // e o BattleEngine já impede invisibilidade consecutiva (can_cloak=false).
          const is_cloak_carryover = carryover_pos && ship.last_arma === WEAPONS.CLOAK;
          if (!is_cloak_carryover) {
            return {
              ok: false,
              severity: 'soft',
              code: 'cloak_cooldown',
              reason: `Nave ${i} não pode ativar invisibilidade em dois turnos seguidos.`,
            };
          }
        }
      }
    }

    moves.push({ ship_id: i, x, y, rotation, arma, tx, ty });
  }

  let black_hole_destinations = null;
  if (a.pbx1 !== undefined) {
    black_hole_destinations = {};
    for (let i = 1; i <= TOTAL_SHIPS; i += 1) {
      const pbx = parse_num_strict(a[`pbx${i}`]);
      const pby = parse_num_strict(a[`pby${i}`]);
      if (pbx === null || pby === null || !is_in_arena(pbx, pby, 50)) {
        return { ok: false, code: 'invalid_black_hole_dest', reason: `Destino pbx${i}/pby${i} do buraco negro inválido.` };
      }
      black_hole_destinations[`pbx${i}`] = pbx;
      black_hole_destinations[`pby${i}`] = pby;
    }
  }

  return {
    ok: true,
    data: { player, moves, black_hole_destinations },
  };
}

module.exports = {
  validate_choices,
  validate_moves,
  MOVE_TOLERANCE_PX,
};
