'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { BattleEngine } = require('../../src/game-server/engine/battle_engine.js');
const { validate_choices, validate_moves } = require('../../src/game-server/engine/validator.js');
const {
  ARENA,
  WEAPONS,
  SPAWN_POSITIONS,
  build_choices_xml,
  build_moves_xml,
} = require('../../src/bots/game_data.js');

function make_choices(equipe, ships, scenario = { cenario: 0, asteroids: [], black_hole: null }) {
  return { equipe, raca: 1, scenario, ships };
}

function default_ships(arma1 = WEAPONS.LASER, arma2 = WEAPONS.TORPEDO, model = 3) {
  return [
    { model, arma1, arma2 },
    { model, arma1, arma2 },
    { model, arma1, arma2 },
  ];
}

function stay_moves(engine, team, overrides = {}) {
  const offset = (team - 1) * 3;
  const moves = [];
  for (let k = 1; k <= 3; k += 1) {
    const id = offset + k;
    const s = engine.ships.get(id);
    const ov = overrides[id] || {};
    moves.push({
      ship_id: id,
      x: ov.x !== undefined ? ov.x : s.x,
      y: ov.y !== undefined ? ov.y : s.y,
      rotation: ov.rotation !== undefined ? ov.rotation : s.rotation,
      arma: ov.arma !== undefined ? ov.arma : WEAPONS.NONE,
      tx: ov.tx !== undefined ? ov.tx : s.x,
      ty: ov.ty !== undefined ? ov.ty : s.y,
    });
  }
  return moves;
}

describe('engine v2: réplica fiel ao thorvarium2.swf', () => {
  it('preserva o quirk de spawn py4/py6 usando cx0 (frame_145)', () => {
    const engine = new BattleEngine({
      team1_choices: make_choices(1, default_ships()),
      team2_choices: make_choices(2, default_ships()),
    });
    assert.equal(engine.ships.get(4).y, ARENA.cx0 + ARENA.height);
    assert.equal(engine.ships.get(5).y, ARENA.cy0 + ARENA.height);
    assert.equal(engine.ships.get(6).y, ARENA.cx0 + ARENA.height - 61);
  });

  it('aplica torpedo (300 dano) com redução de 50% por escudo (150 dano)', () => {
    const engine = new BattleEngine({
      team1_choices: make_choices(1, default_ships(WEAPONS.TORPEDO, WEAPONS.SHIELD, 3)),
      team2_choices: make_choices(2, default_ships(WEAPONS.TORPEDO, WEAPONS.SHIELD, 3)),
    });
    const s1 = engine.ships.get(1);
    const s4 = engine.ships.get(4);
    s1.x = 200; s1.y = 200;
    s4.x = 300; s4.y = 200;

    // Sem escudo: 300 de dano
    engine.resolve_turn(
      stay_moves(engine, 1, { 1: { arma: WEAPONS.TORPEDO, tx: 300, ty: 200 } }),
      stay_moves(engine, 2)
    );
    assert.equal(s4.hp, 800 - 300);

    // Com escudo: 150 de dano
    engine.resolve_turn(
      stay_moves(engine, 1, { 1: { arma: WEAPONS.TORPEDO, tx: 300, ty: 200 } }),
      stay_moves(engine, 2, { 4: { arma: WEAPONS.SHIELD } })
    );
    assert.equal(s4.hp, 500 - 150);
  });

  it('aplica laser em 5 frames (15..19 -> 5 * 20 = 100 dano) atravessando asteroides', () => {
    const scenario = {
      cenario: 1,
      asteroids: [
        { x: 50, y: 50, frame: 1 }, // ast0 (ignorado)
        { x: 230, y: 170, frame: 1 }, // ast1 no caminho entre 200,200 e 350,200
      ],
      black_hole: null,
    };
    const engine = new BattleEngine({
      team1_choices: make_choices(1, default_ships(WEAPONS.LASER, WEAPONS.TORPEDO, 3), scenario),
      team2_choices: make_choices(2, default_ships(WEAPONS.LASER, WEAPONS.TORPEDO, 3)),
    });
    const s1 = engine.ships.get(1);
    const s4 = engine.ships.get(4);
    s1.x = 200; s1.y = 200;
    s4.x = 370; s4.y = 200;

    engine.resolve_turn(
      stay_moves(engine, 1, { 1: { arma: WEAPONS.LASER, tx: 370, ty: 200 } }),
      stay_moves(engine, 2)
    );
    assert.equal(s4.hp, 800 - 100);
  });

  it('preserva o quirk de ast0 não colidir com torpedo, enquanto ast1 bloqueia', () => {
    const sc_ast0 = { cenario: 1, asteroids: [{ x: 240, y: 160, frame: 1 }], black_hole: null };
    const eng0 = new BattleEngine({
      team1_choices: make_choices(1, default_ships(WEAPONS.TORPEDO, WEAPONS.LASER, 3), sc_ast0),
      team2_choices: make_choices(2, default_ships(WEAPONS.TORPEDO, WEAPONS.LASER, 3)),
    });
    eng0.ships.get(1).x = 200; eng0.ships.get(1).y = 200;
    eng0.ships.get(4).x = 380; eng0.ships.get(4).y = 200;
    eng0.resolve_turn(
      stay_moves(eng0, 1, { 1: { arma: WEAPONS.TORPEDO, tx: 380, ty: 200 } }),
      stay_moves(eng0, 2)
    );
    assert.equal(eng0.ships.get(4).hp, 500, 'ast0 não deve bloquear torpedo (fiel ao SWF)');

    const sc_ast1 = {
      cenario: 1,
      asteroids: [{ x: 50, y: 400, frame: 1 }, { x: 240, y: 160, frame: 1 }],
      black_hole: null,
    };
    const eng1 = new BattleEngine({
      team1_choices: make_choices(1, default_ships(WEAPONS.TORPEDO, WEAPONS.LASER, 3), sc_ast1),
      team2_choices: make_choices(2, default_ships(WEAPONS.TORPEDO, WEAPONS.LASER, 3)),
    });
    eng1.ships.get(1).x = 200; eng1.ships.get(1).y = 200;
    eng1.ships.get(4).x = 380; eng1.ships.get(4).y = 200;
    eng1.resolve_turn(
      stay_moves(eng1, 1, { 1: { arma: WEAPONS.TORPEDO, tx: 380, ty: 200 } }),
      stay_moves(eng1, 2)
    );
    assert.equal(eng1.ships.get(4).hp, 800, 'ast1 deve bloquear torpedo');
  });

  it('preserva autodestruição (DefineSprite_503: 800 dano ignorando escudo) e EMP (DefineSprite_517)', () => {
    const engine = new BattleEngine({
      team1_choices: make_choices(1, default_ships(WEAPONS.AUTODESTRUCT, WEAPONS.EMP, 5)),
      team2_choices: make_choices(2, default_ships(WEAPONS.SHIELD, WEAPONS.LASER, 5)),
    });
    const s1 = engine.ships.get(1);
    const s2 = engine.ships.get(2);
    const s4 = engine.ships.get(4);
    const s5 = engine.ships.get(5);
    s1.x = 250; s1.y = 250;
    s4.x = 290; s4.y = 250; // fora de colisão nave-nave, dentro do alcance da autodestruição de s1
    s2.x = 400; s2.y = 300;
    s5.x = 435; s5.y = 300; // fora de colisão nave-nave, dentro do alcance do EMP de s2

    engine.resolve_turn(
      stay_moves(engine, 1, {
        1: { arma: WEAPONS.AUTODESTRUCT },
        2: { arma: WEAPONS.EMP },
      }),
      stay_moves(engine, 2, {
        4: { arma: WEAPONS.SHIELD },
      })
    );
    assert.equal(s1.alive, false);
    assert.equal(s4.hp, 1200 - 800);
    assert.equal(s5.disabled, true);
  });

  it('aplica granada (projétil móvel com atingidas) e teleporte de buraco negro', () => {
    const scenario = {
      cenario: 2,
      asteroids: [],
      black_hole: {
        x: 300,
        y: 300,
        destinations: { pbx1: 500, pby1: 400, pbx2: 100, pby2: 100, pbx3: 100, pby3: 100, pbx4: 100, pby4: 100, pbx5: 100, pby5: 100, pbx6: 100, pby6: 100 },
      },
    };
    const engine = new BattleEngine({
      team1_choices: make_choices(1, default_ships(WEAPONS.GRENADE, WEAPONS.TORPEDO, 3), scenario),
      team2_choices: make_choices(2, default_ships(WEAPONS.GRENADE, WEAPONS.TORPEDO, 3)),
    });
    const s1 = engine.ships.get(1);
    const s2 = engine.ships.get(2);
    const s4 = engine.ships.get(4);
    s1.x = 280; s1.y = 330; // vai atravessar buraco negro em (300+4..300+64, 300+4..300+64)
    s2.x = 150; s2.y = 150;
    s4.x = 300; s4.y = 150;

    engine.resolve_turn(
      stay_moves(engine, 1, {
        1: { x: 350, y: 330 },
        2: { arma: WEAPONS.GRENADE, tx: 300, ty: 150 },
      }),
      stay_moves(engine, 2)
    );

    assert.equal(s1.x, 500);
    assert.equal(s1.y, 400);
    assert.equal(s4.hp, 800 - 200);
  });

  it('preserva quirk de checaGameOver (mortas2 conta naves 3..6)', () => {
    const engine = new BattleEngine({
      team1_choices: make_choices(1, default_ships()),
      team2_choices: make_choices(2, default_ships()),
    });
    // Nave 3 (time 1) + Naves 4 e 5 (time 2) mortas; nave 6 (time 2) viva -> mortas2 === 3 -> team1 vence!
    engine.ships.get(3).alive = false;
    engine.ships.get(4).alive = false;
    engine.ships.get(5).alive = false;

    const res = engine.resolve_turn(stay_moves(engine, 1), stay_moves(engine, 2));
    assert.equal(res.outcome, 'team1');
  });

  it('validator rejeita payloads inválidos (NaN, velocidade excedida, arma não equipada, cloak consecutivo, EMP)', () => {
    const bad_choices = validate_choices('<choices equipe="1" raca="1" cenario="0" n1="99" n2="1" n3="1" n1a1="1" n1a2="2" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />', { expected_team: 1 });
    assert.equal(bad_choices.ok, false);
    assert.equal(bad_choices.code, 'invalid_ship_model');

    const c1_xml = build_choices_xml(make_choices(1, default_ships(WEAPONS.CLOAK, WEAPONS.LASER, 5)));
    const c2_xml = build_choices_xml(make_choices(2, default_ships(WEAPONS.LASER, WEAPONS.TORPEDO, 5)));
    const v1 = validate_choices(c1_xml, { expected_team: 1 });
    const v2 = validate_choices(c2_xml, { expected_team: 2 });
    assert.equal(v1.ok, true);
    assert.equal(v2.ok, true);

    const engine = new BattleEngine({ team1_choices: v1.data, team2_choices: v2.data });
    const s1 = engine.ships.get(1);

    // Exceder velocidade (modelo 5 tem speed = 120)
    const fast_xml = build_moves_xml({
      player: 1,
      moves: stay_moves(engine, 1, { 1: { x: s1.x + 300, y: s1.y } }),
    });
    const res_fast = validate_moves(fast_xml, { expected_team: 1, engine });
    assert.equal(res_fast.ok, false);
    assert.equal(res_fast.code, 'speed_exceeded');

    // Arma não equipada (torpedo quando equipou cloak/laser)
    const bad_wpn_xml = build_moves_xml({
      player: 1,
      moves: stay_moves(engine, 1, { 1: { arma: WEAPONS.TORPEDO } }),
    });
    const res_wpn = validate_moves(bad_wpn_xml, { expected_team: 1, engine });
    assert.equal(res_wpn.ok, false);
    assert.equal(res_wpn.code, 'unequipped_weapon');

    // Cloak no turno 1 funciona, mas no turno 2 é rejeitado
    const cloak_xml = build_moves_xml({
      player: 1,
      moves: stay_moves(engine, 1, { 1: { arma: WEAPONS.CLOAK } }),
    });
    const ok_cloak = validate_moves(cloak_xml, { expected_team: 1, engine });
    assert.equal(ok_cloak.ok, true);
    engine.resolve_turn(ok_cloak.data.moves, stay_moves(engine, 2));

    // Carryover exato (timer estourado sem clicar na nave): aceito, mas BattleEngine não ativa cloak
    const ok_cloak_carryover = validate_moves(cloak_xml, { expected_team: 1, engine });
    assert.equal(ok_cloak_carryover.ok, true);

    // Uso ativo de Cloak em dois turnos seguidos (com novo movimento): bloqueado
    const active_cloak2_xml = build_moves_xml({
      player: 1,
      moves: stay_moves(engine, 1, { 1: { x: s1.x + 20, arma: WEAPONS.CLOAK } }),
    });
    const bad_cloak2 = validate_moves(active_cloak2_xml, { expected_team: 1, engine });
    assert.equal(bad_cloak2.ok, false);
    assert.equal(bad_cloak2.code, 'cloak_cooldown');

    // Nave desabilitada por EMP tentando agir
    s1.disabled = true;
    const emp_xml = build_moves_xml({
      player: 1,
      moves: stay_moves(engine, 1, { 1: { arma: WEAPONS.LASER } }),
    });
    const bad_emp = validate_moves(emp_xml, { expected_team: 1, engine });
    assert.equal(bad_emp.ok, false);
    assert.equal(bad_emp.code, 'disabled_ship_acted');
  });

  it('suporta thorvarium 1.2/1.3 (version=v1): choices sem raca/cenario, armas 1..6 e Mina (arma 4 = 400 dano)', () => {
    const c1_xml = '<choices equipe="1" n1="3" n2="3" n3="3" n1a1="4" n1a2="1" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />';
    const c2_xml = '<choices equipe="2" n1="3" n2="3" n3="3" n1a1="1" n1a2="2" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />';
    const v1 = validate_choices(c1_xml, { expected_team: 1, version: 'v1' });
    const v2 = validate_choices(c2_xml, { expected_team: 2, version: 'v1' });
    assert.equal(v1.ok, true);
    assert.equal(v2.ok, true);

    // Arma 8 (Granada) não existe na v1
    const bad_v1 = validate_choices('<choices equipe="1" n1="3" n2="3" n3="3" n1a1="8" n1a2="1" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />', { expected_team: 1, version: 'v1' });
    assert.equal(bad_v1.ok, false);
    assert.equal(bad_v1.code, 'invalid_weapon');

    const engine = new BattleEngine({ team1_choices: v1.data, team2_choices: v2.data, version: 'v1' });
    const s1 = engine.ships.get(1);
    const s4 = engine.ships.get(4);
    s1.x = 250; s1.y = 250;
    s4.x = 350; s4.y = 250;

    // Turno 1: s1 larga mina em (250, 250) e se afasta para (250, 150)
    engine.resolve_turn(
      stay_moves(engine, 1, { 1: { x: 250, y: 150, arma: 4 } }),
      stay_moves(engine, 2)
    );
    assert.equal(engine.mines.length, 1);
    assert.equal(engine.mines[0].armed, true);

    // Turno 2: s4 passa por cima de (250, 250) e toma 400 de dano da mina
    engine.resolve_turn(
      stay_moves(engine, 1),
      stay_moves(engine, 2, { 4: { x: 230, y: 250 } })
    );
    assert.equal(s4.hp, 800 - 400);
    assert.equal(engine.mines.length, 0);
  });

  it('regressão real: aceita carryover de EMP (shortfall 49/50 ticks + Twips) e Buraco Negro sem falsos positivos', () => {
    // Reproduz replay real de EMP (Nave 3 com EMP no R2 -> parada em 266.4,126.05 vs dest 270.3,126.65)
    const c2 = validate_choices(
      '<choices equipe="2" raca="1" cenario="1" nasteroides="5" astx0="369" asty0="238" astf0="2" astx1="347" asty1="351" astf1="4" astx2="327" asty2="80" astf2="3" astx3="163" asty3="98" astf3="2" astx4="327" asty4="150" astf4="5" n1="2" n2="5" n3="5" n1a1="1" n1a2="4" n2a1="4" n2a2="2" n3a1="4" n3a2="2" />',
      { expected_team: 2 }
    ).data;
    const c1 = validate_choices(
      '<choices equipe="1" raca="1" cenario="1" nasteroides="2" astx0="257" asty0="253" astf0="5" astx1="58" asty1="255" astf1="3" n1="1" n2="3" n3="5" n1a1="1" n1a2="2" n2a1="2" n2a2="7" n3a1="6" n3a2="7" />',
      { expected_team: 1 }
    ).data;
    const eng = new BattleEngine({ team1_choices: c1, team2_choices: c2 });

    const r1_p1 = validate_moves('<jogada tY3="" tX3="" arma3="0" R3="-69.65" Y3="144.45" X3="153.55" tY2="494.75" tX2="634.85" arma2="2" R2="-48.86" Y2="73.15" X2="77" tY1="512.25" tX1="655.9" arma1="1" R1="-89.82" Y1="42.85" X1="462" player="1" />', { expected_team: 1, engine: eng });
    const r1_p2 = validate_moves('<jogada player="2" X4="597" Y4="441" R4="-183" arma4="1" tX4="41" tY4="124" X5="632" Y5="488" R5="-230" arma5="4" tX5="41" tY5="43" X6="622" Y6="385" R6="-211" arma6="2" tX6="60" tY6="43" />', { expected_team: 2, engine: eng });
    assert.equal(r1_p1.ok, true);
    assert.equal(r1_p2.ok, true);
    eng.resolve_turn(r1_p1.data.moves, r1_p2.data.moves);

    const r2_p1 = validate_moves('<jogada tY3="" tX3="" arma3="7" R3="-97.32" Y3="126.65" X3="270.3" tY2="439.45" tX2="605.85" arma2="2" R2="10.61" Y2="254.45" X2="41" tY1="513" tX1="638.15" arma1="1" R1="-56.19" Y1="176.85" X1="659.65" player="1" />', { expected_team: 1, engine: eng });
    const r2_p2 = validate_moves('<jogada player="2" X4="523" Y4="395" R4="-237" arma4="4" tX4="437" tY4="43" X5="608" Y5="470" R5="-231" arma5="4" tX5="77" tY5="97" X6="631" Y6="352" R6="-165" arma6="4" tX6="391" tY6="43" />', { expected_team: 2, engine: eng });
    assert.equal(r2_p1.ok, true);
    assert.equal(r2_p2.ok, true);
    eng.resolve_turn(r2_p1.data.moves, r2_p2.data.moves);

    // Nave 3 está desabilitada e parou 3.95px antes de (270.3, 126.65)
    assert.equal(eng.ships.get(3).disabled, true);
    assert.ok(Math.hypot(270.3 - eng.ships.get(3).x, 126.65 - eng.ships.get(3).y) > 3);

    // Round 3: cliente honesto reenvia (270.3, 126.65) com arma3="0" (clicou Não atirar) ou arma3="7" (não clicou)
    const r3_nao_atira = validate_moves('<jogada player="1" X1="655.1" Y1="172.85" R1="0" arma1="0" X2="41" Y2="248.8" R2="0" arma2="0" X3="270.3" Y3="126.65" R3="-97.32" arma3="0" />', { expected_team: 1, engine: eng });
    assert.equal(r3_nao_atira.ok, true, r3_nao_atira.reason);

    const r3_untouched = validate_moves('<jogada player="1" X1="655.1" Y1="172.85" R1="0" arma1="0" X2="41" Y2="248.8" R2="0" arma2="0" X3="270.3" Y3="126.65" R3="-97.32" arma3="7" />', { expected_team: 1, engine: eng });
    assert.equal(r3_untouched.ok, true, r3_untouched.reason);

    // Buraco Negro: se a nave 2 foi teleportada 400px longe de last_dest, carryover exato é aceito
    const s2 = eng.ships.get(2);
    s2.x = 500;
    s2.y = 450;
    const bh_carry = validate_moves(`<jogada player="1" X1="655.1" Y1="172.85" R1="0" arma1="0" X2="${s2.last_dest_x}" Y2="${s2.last_dest_y}" R2="0" arma2="0" X3="270.3" Y3="126.65" R3="-97.32" arma3="0" />`, { expected_team: 1, engine: eng });
    assert.equal(bh_carry.ok, true, bh_carry.reason);
  });
});
