'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { ARENA, WEAPONS } = require('../../src/bots/game_data.js');
const { BattleSim } = require('../../src/bots/battle_sim.js');
const { DIFFICULTIES, choose_loadout, plan_turn } = require('../../src/bots/ai.js');

function make_rng(seed = 123456) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('bot/ai: níveis de dificuldade e invariantes', () => {
  it('gera loadouts e jogadas válidas dentro da arena para facil, medio e dificil', () => {
    const rng = make_rng(42);
    for (const diff of DIFFICULTIES) {
      const c1 = choose_loadout(diff, 1, rng);
      const c2 = choose_loadout(diff, 2, rng);
      assert.equal(c1.ships.length, 3);
      assert.equal(c2.ships.length, 3);

      const sim = new BattleSim({ team1_choices: c1, team2_choices: c2 });
      const m1 = plan_turn(sim, 1, diff, rng);
      const m2 = plan_turn(sim, 2, diff, rng);

      for (const m of [...m1, ...m2]) {
        assert.ok(m.x >= ARENA.min_x && m.x <= ARENA.max_x);
        assert.ok(m.y >= ARENA.min_y && m.y <= ARENA.max_y);
        assert.ok(m.arma >= 0 && m.arma <= 8);
      }
    }
  });

  it('bot dificil vence consistentemente mais que bot facil em partidas simuladas', () => {
    const rng = make_rng(98765);
    let hard_wins = 0;
    let easy_wins = 0;
    const matches = 20;

    for (let g = 0; g < matches; g += 1) {
      const c1 = choose_loadout('dificil', 1, rng);
      const c2 = choose_loadout('facil', 2, rng);
      const sim = new BattleSim({ team1_choices: c1, team2_choices: c2 });

      let outcome = null;
      for (let r = 0; r < 50 && !outcome; r += 1) {
        const m1 = plan_turn(sim, 1, 'dificil', rng);
        const m2 = plan_turn(sim, 2, 'facil', rng);
        outcome = sim.apply_turn(m1, m2).outcome;
      }

      if (outcome === 'team1') hard_wins += 1;
      else if (outcome === 'team2') easy_wins += 1;
    }

    assert.ok(
      hard_wins > easy_wins,
      `Esperado dificil (${hard_wins}) vencer mais que facil (${easy_wins})`
    );
  });

  it('IA difícil prefere granada quando asteroide bloqueia linha de tiro e usa EMP/Autodestruição taticamente', () => {
    const rng = make_rng(777);
    const scenario = {
      cenario: 1,
      asteroids: [
        { x: 50, y: 400, frame: 1 }, // ast0 (ignorado no SWF)
        { x: 220, y: 160, frame: 1 }, // ast1 bloqueando entre (150,200) e (370,200)
      ],
      black_hole: null,
    };
    const t1 = {
      equipe: 1, raca: 1, scenario,
      ships: [
        { model: 3, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.GRENADE },
        { model: 2, arma1: WEAPONS.EMP, arma2: WEAPONS.LASER },
        { model: 3, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.AUTODESTRUCT },
      ],
    };
    const t2 = {
      equipe: 2, raca: 2, scenario,
      ships: [
        { model: 4, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
        { model: 4, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
        { model: 4, arma1: WEAPONS.LASER, arma2: WEAPONS.TORPEDO },
      ],
    };

    const sim = new BattleSim({ team1_choices: t1, team2_choices: t2 });
    // Ship 1 atrás do asteroide mirando em Ship 4 (parada)
    sim.ships.get(1).x = 150;
    sim.ships.get(1).y = 200;
    sim.ships.get(4).x = 370;
    sim.ships.get(4).y = 200;
    sim.ships.get(4).prev_x = 370;
    sim.ships.get(4).prev_y = 200;
    sim.ships.get(4).hp = 300; // alvo prioritário (focus fire)

    // Ship 2 com EMP bem perto de Ship 5
    sim.ships.get(2).x = 450;
    sim.ships.get(2).y = 400;
    sim.ships.get(5).x = 470;
    sim.ships.get(5).y = 400;
    sim.ships.get(5).prev_x = 470;
    sim.ships.get(5).prev_y = 400;

    // Ship 3 com HP crítico e Autodestruição bem perto de Ship 6
    sim.ships.get(3).x = 520;
    sim.ships.get(3).y = 150;
    sim.ships.get(3).hp = 100;
    sim.ships.get(6).x = 540;
    sim.ships.get(6).y = 150;
    sim.ships.get(6).prev_x = 540;
    sim.ships.get(6).prev_y = 150;

    const moves = plan_turn(sim, 1, 'dificil', rng);
    assert.equal(moves[0].arma, WEAPONS.GRENADE);
    assert.equal(moves[1].arma, WEAPONS.EMP);
  });
});
