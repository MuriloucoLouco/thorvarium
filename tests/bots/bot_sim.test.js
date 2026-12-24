'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  ARENA,
  WEAPONS,
  generate_scenario,
  generate_black_hole_destinations,
  build_choices_xml,
  parse_choices_xml,
  build_moves_xml,
  parse_moves_xml,
} = require('../../src/bots/game_data.js');
const { BattleSim } = require('../../src/bots/battle_sim.js');

describe('bot/game_data: serialização e parse de XMLs', () => {
  it('faz round-trip de <choices> para os 3 cenários (0 aberto, 1 asteroides, 2 buraco negro)', () => {
    const ships = [
      { model: 1, arma1: 1, arma2: 2 },
      { model: 3, arma1: 3, arma2: 4 },
      { model: 5, arma1: 8, arma2: 5 },
    ];

    for (const cenario of [0, 1, 2]) {
      const scenario = generate_scenario(cenario);
      const xml = build_choices_xml({ equipe: 2, raca: 2, scenario, ships });
      const parsed = parse_choices_xml(xml);
      assert.ok(parsed);
      assert.equal(parsed.equipe, 2);
      assert.equal(parsed.raca, 2);
      assert.equal(parsed.scenario.cenario, cenario);
      assert.deepEqual(parsed.ships, ships);
      if (cenario === 1) {
        assert.equal(parsed.scenario.asteroids.length, scenario.asteroids.length);
      }
      if (cenario === 2) {
        assert.ok(parsed.scenario.black_hole);
        assert.equal(parsed.scenario.black_hole.x, scenario.black_hole.x);
      }
    }
  });

  it('faz round-trip de <jogada> com e sem destinos de buraco negro', () => {
    const moves = [
      { ship_id: 1, x: 150, y: 120, rotation: 45, arma: WEAPONS.TORPEDO, tx: 500, ty: 400 },
      { ship_id: 2, x: 120, y: 180, rotation: 90, arma: WEAPONS.LASER, tx: 480, ty: 380 },
      { ship_id: 3, x: 200, y: 210, rotation: 10, arma: WEAPONS.SHIELD, tx: 200, ty: 210 },
    ];
    const bh = generate_black_hole_destinations();
    const xml = build_moves_xml({ player: 1, moves, black_hole_destinations: bh });
    const parsed = parse_moves_xml(xml);

    assert.ok(parsed);
    assert.equal(parsed.player, 1);
    assert.equal(parsed.moves.length, 3);
    assert.equal(parsed.moves[0].x, 150);
    assert.equal(parsed.moves[0].arma, WEAPONS.TORPEDO);
    assert.ok(parsed.black_hole_destinations);
    assert.equal(parsed.black_hole_destinations.pbx1, bh.pbx1);
  });
});

describe('bot/battle_sim: física, dano e condição de vitória', () => {
  it('aplica dano de granada, reduz pela metade com escudo e respeita cooldown de invisibilidade', () => {
    const t1 = {
      equipe: 1, raca: 1, scenario: { cenario: 0, asteroids: [], black_hole: null },
      ships: [
        { model: 1, arma1: WEAPONS.GRENADE, arma2: WEAPONS.CLOAK },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
      ],
    };
    const t2 = {
      equipe: 2, raca: 2, scenario: { cenario: 0, asteroids: [], black_hole: null },
      ships: [
        { model: 1, arma1: WEAPONS.SHIELD, arma2: WEAPONS.LASER },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
      ],
    };

    const sim = new BattleSim({ team1_choices: t1, team2_choices: t2 });
    const s4 = sim.ships.get(4);
    const initial_hp = s4.hp; // 400

    // Ship 1 joga granada (200 dano) em cima da Ship 4, que está de escudo (metade = 100)
    sim.apply_turn(
      [
        { ship_id: 1, x: 120, y: 120, rotation: 0, arma: WEAPONS.GRENADE, tx: s4.x, ty: s4.y },
        { ship_id: 2, x: 60, y: 60, rotation: 0, arma: WEAPONS.CLOAK, tx: 60, ty: 60 },
        { ship_id: 3, x: 60, y: 120, rotation: 0, arma: WEAPONS.NONE, tx: 60, ty: 120 },
      ],
      [
        { ship_id: 4, x: s4.x, y: s4.y, rotation: 180, arma: WEAPONS.SHIELD, tx: s4.x, ty: s4.y },
        { ship_id: 5, x: 650, y: 500, rotation: 180, arma: WEAPONS.NONE, tx: 650, ty: 500 },
        { ship_id: 6, x: 650, y: 440, rotation: 180, arma: WEAPONS.NONE, tx: 650, ty: 440 },
      ]
    );

    assert.equal(sim.ships.get(4).hp, initial_hp - 100);
    assert.equal(sim.ships.get(2).cloaked, true);
    assert.equal(sim.ships.get(2).can_cloak, false);
    assert.equal(sim.round, 2);
  });

  it('mantém destinos dentro dos limites da arena mesmo com movimento exagerado', () => {
    const base = {
      equipe: 1, raca: 1, scenario: { cenario: 0, asteroids: [], black_hole: null },
      ships: [
        { model: 1, arma1: 1, arma2: 2 },
        { model: 1, arma1: 1, arma2: 2 },
        { model: 1, arma1: 1, arma2: 2 },
      ],
    };
    const sim = new BattleSim({ team1_choices: base, team2_choices: { ...base, equipe: 2 } });
    sim.apply_turn(
      [
        { ship_id: 1, x: -999, y: -999, rotation: 0, arma: 0, tx: 0, ty: 0 },
        { ship_id: 2, x: 9999, y: 9999, rotation: 0, arma: 0, tx: 0, ty: 0 },
        { ship_id: 3, x: 50, y: 50, rotation: 0, arma: 0, tx: 0, ty: 0 },
      ],
      [
        { ship_id: 4, x: 600, y: 500, rotation: 0, arma: 0, tx: 0, ty: 0 },
        { ship_id: 5, x: 650, y: 500, rotation: 0, arma: 0, tx: 0, ty: 0 },
        { ship_id: 6, x: 650, y: 440, rotation: 0, arma: 0, tx: 0, ty: 0 },
      ]
    );

    for (const s of sim.ships.values()) {
      // Twips truncation em 49 passos pode deslocar até ~1.5 px nas bordas (fiel ao Ruffle)
      assert.ok(s.x >= ARENA.min_x - 2 && s.x <= ARENA.max_x + 2);
      assert.ok(s.y >= ARENA.min_y - 2 && s.y <= ARENA.max_y + 2);
    }
  });

  it('bloqueia torpedos em asteroides conforme tag#1042 do thorvarium2.swf', () => {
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
        { model: 3, arma1: WEAPONS.TORPEDO, arma2: WEAPONS.LASER },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
      ],
    };
    const t2 = {
      equipe: 2, raca: 2, scenario,
      ships: [
        { model: 3, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
        { model: 1, arma1: WEAPONS.NONE, arma2: WEAPONS.NONE },
      ],
    };

    const sim = new BattleSim({ team1_choices: t1, team2_choices: t2 });
    // Coloca Ship 1 à esquerda do asteroide (150, 200) e Ship 4 à direita (370, 200)
    sim.ships.get(1).x = 150;
    sim.ships.get(1).y = 200;
    sim.ships.get(4).x = 370;
    sim.ships.get(4).y = 200;
    const hp_before = sim.ships.get(4).hp;

    sim.apply_turn(
      [
        { ship_id: 1, x: 150, y: 200, rotation: 0, arma: WEAPONS.TORPEDO, tx: 370, ty: 200 },
        { ship_id: 2, x: 60, y: 60, rotation: 0, arma: WEAPONS.NONE, tx: 60, ty: 60 },
        { ship_id: 3, x: 60, y: 120, rotation: 0, arma: WEAPONS.NONE, tx: 60, ty: 120 },
      ],
      [
        { ship_id: 4, x: 370, y: 200, rotation: 180, arma: WEAPONS.NONE, tx: 370, ty: 200 },
        { ship_id: 5, x: 650, y: 500, rotation: 180, arma: WEAPONS.NONE, tx: 650, ty: 500 },
        { ship_id: 6, x: 650, y: 440, rotation: 180, arma: WEAPONS.NONE, tx: 650, ty: 440 },
      ]
    );

    // Torpedo foi destruído pelo asteroide no meio do caminho -> Ship 4 intacta
    assert.equal(sim.ships.get(4).hp, hp_before);
  });
});
