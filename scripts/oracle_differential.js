'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { BattleEngine } = require('../src/game-server/engine/battle_engine.js');
const { validate_choices, validate_moves } = require('../src/game-server/engine/validator.js');
const { BattleSim } = require('../src/bots/battle_sim.js');
const { choose_loadout, plan_turn } = require('../src/bots/ai.js');
const { generate_scenario, generate_black_hole_destinations } = require('../src/bots/game_data.js');
const { build_moves_xml } = require('../src/bots/game_data.js');
const { run_ruffle_oracle } = require('./ruffle_oracle.js');

const SWF_V13 = path.resolve(__dirname, '../swf/patched/thorvarium1.3.swf');

const RUFFLE_BIN = process.env.RUFFLE_BIN || '';
const HAS_RUFFLE = Boolean(RUFFLE_BIN && fs.existsSync(RUFFLE_BIN));

function make_rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function assert_states_match(js_ships, rf_ships, label) {
  for (let i = 0; i < 6; i += 1) {
    const a = js_ships[i];
    const b = rf_ships[i];
    assert.equal(a.alive, b.alive, `${label} Ship #${a.id} alive mismatch: JS=${a.alive} vs RUFFLE=${b.alive}`);
    if (a.alive) {
      assert.ok(
        Math.abs(a.x - b.x) <= 0.1,
        `${label} Ship #${a.id} x mismatch: JS=${a.x} vs RUFFLE=${b.x}`
      );
      assert.ok(
        Math.abs(a.y - b.y) <= 0.1,
        `${label} Ship #${a.id} y mismatch: JS=${a.y} vs RUFFLE=${b.y}`
      );
      assert.equal(
        Math.round(a.hp),
        Math.round(b.hp),
        `${label} Ship #${a.id} hp mismatch: JS=${a.hp} vs RUFFLE=${b.hp}`
      );
      assert.equal(
        a.disabled,
        b.disabled,
        `${label} Ship #${a.id} disabled mismatch: JS=${a.disabled} vs RUFFLE=${b.disabled}`
      );
    }
  }
}

describe('oracle diferencial: BattleEngine JS vs Ruffle real (240 FPS headless)', { skip: !HAS_RUFFLE }, () => {
  it('bate 100% na partida real gravada (Round 1 + Round 2 com asteroides, torpedo longo, granada e EMP)', async () => {
    const c2_xml = '<choices equipe="2" raca="2" cenario="1" nasteroides="2" astx0="159" asty0="65" astf0="5" astx1="212" asty1="220" astf1="3" n1="1" n2="5" n3="5" n1a1="2" n1a2="1" n2a1="1" n2a2="2" n3a1="4" n3a2="1" />';
    const c1_xml = '<choices equipe="1" raca="1" cenario="1" nasteroides="2" astx0="370" asty0="303" astf0="2" astx1="275" asty1="145" astf1="4" n1="5" n2="3" n3="2" n1a1="2" n1a2="7" n2a1="1" n2a2="4" n3a1="3" n3a2="8" />';
    const m1r1 = '<jogada tY3="500" tX3="596.5" arma3="3" R3="179.325963102016" Y3="98.5" X3="41" tY2="43" tX2="41" arma2="1" R2="-36.5755726002855" Y2="135.5" X2="110.65" tY1="43" tX1="70.85" arma1="2" R1="71.3330857257798" Y1="43" X1="98.35" player="1" />';
    const m2r1 = '<jogada player="2" X4="391" Y4="488" R4="-264" arma4="1" tX4="41" tY4="156" X5="621" Y5="472" R5="-225" arma5="1" tX5="50" tY5="103" X6="636" Y6="425" R6="-225" arma6="1" tX6="41" tY6="116" />';
    const m1r2 = '<jogada tY3="91.2" tX3="67.6" arma3="8" R3="179.325963102016" Y3="91.15" X3="41" tY2="43" tX2="41" arma2="4" R2="169.548367056011" Y2="126.85" X2="106.3" tY1="43" tX1="70.85" arma1="7" R1="-50.403117215588" Y1="118.2" X1="189.6" player="1" />';
    const m2r2 = '<jogada player="2" X4="245" Y4="365" R4="-230" arma4="2" tX4="158" tY4="207" X5="584" Y5="448" R5="-237" arma5="2" tX5="42" tY5="89" X6="624" Y6="393" R6="-201" arma6="4" tX6="98" tY6="201" />';

    const c1 = validate_choices(c1_xml, { expected_team: 1 }).data;
    const c2 = validate_choices(c2_xml, { expected_team: 2 }).data;
    const turns = [
      { team1_moves: validate_moves(m1r1, { expected_team: 1 }).data.moves, team2_moves: validate_moves(m2r1, { expected_team: 2 }).data.moves },
      { team1_moves: validate_moves(m1r2, { expected_team: 1 }).data.moves, team2_moves: validate_moves(m2r2, { expected_team: 2 }).data.moves },
    ];

    const oracle = await run_ruffle_oracle({ team1_choices: c1, team2_choices: c2, turns, post_turn_wait_frames: 30 });
    const eng = new BattleEngine({ team1_choices: c1, team2_choices: c2 });
    assert.equal(oracle.states.length, turns.length);
    for (let t = 0; t < turns.length; t += 1) {
      eng.resolve_turn(turns[t].team1_moves, turns[t].team2_moves);
      assert_states_match(eng.get_snapshot().ships, oracle.states[t].ships, `RealMatch R${t + 1}`);
    }
  });

  for (const [seed, cenario] of [[101, 0], [202, 1], [303, 2], [404, 0], [505, 1]]) {
    it(`bate 100% em partida completa Bot vs Bot (seed=${seed}, cenario=${cenario})`, async () => {
      const rng = make_rng(seed);
      const sc = generate_scenario(cenario, rng);
      const lo1 = choose_loadout('dificil', 1, rng);
      const lo2 = choose_loadout('medio', 2, rng);
      const c1 = { equipe: 1, raca: lo1.raca || 1, scenario: sc, ships: lo1.ships };
      const c2 = { equipe: 2, raca: lo2.raca || 2, scenario: { cenario: 0, asteroids: [], black_hole: null }, ships: lo2.ships };

      const sim = new BattleSim({ team1_choices: c1, team2_choices: c2 });
      const turns = [];
      const raw_xml_turns = [];
      for (let r = 0; r < 12; r += 1) {
        const t1 = plan_turn(sim, 1, 'dificil', rng);
        const t2 = plan_turn(sim, 2, 'medio', rng);
        const bh = cenario === 2 ? generate_black_hole_destinations(rng) : null;
        const xml1 = build_moves_xml({ player: 1, moves: t1, black_hole_destinations: bh });
        const xml2 = build_moves_xml({ player: 2, moves: t2 });
        const p1 = validate_moves(xml1, { expected_team: 1 }).data;
        const p2 = validate_moves(xml2, { expected_team: 2 }).data;
        raw_xml_turns.push({ xml1, xml2 });
        turns.push({ team1_moves: p1.moves, team2_moves: p2.moves, black_hole_destinations: p1.black_hole_destinations });
        const res = sim.apply_turn(p1.moves, p2.moves, p1.black_hole_destinations);
        if (res.outcome) break;
      }

      const oracle = await run_ruffle_oracle({
        team1_choices: c1,
        team2_choices: c2,
        turns,
        post_turn_wait_frames: 30,
        timeout_ms: 20000,
      });

      const eng = new BattleEngine({ team1_choices: c1, team2_choices: c2 });
      assert.equal(oracle.states.length, turns.length, `seed=${seed}: oracle deve concluir todos os ${turns.length} turnos`);
      for (let t = 0; t < turns.length; t += 1) {
        const v1 = validate_moves(raw_xml_turns[t].xml1, { expected_team: 1, engine: eng });
        const v2 = validate_moves(raw_xml_turns[t].xml2, { expected_team: 2, engine: eng });
        assert.equal(v1.ok, true, `seed=${seed} R${t + 1} P1 validator falhou: ${v1.code} ${v1.reason}`);
        assert.equal(v2.ok, true, `seed=${seed} R${t + 1} P2 validator falhou: ${v2.code} ${v2.reason}`);
        eng.resolve_turn(v1.data.moves, v2.data.moves, v1.data.black_hole_destinations);
        assert_states_match(eng.get_snapshot().ships, oracle.states[t].ships, `seed=${seed} R${t + 1}`);
      }
    });
  }

  it('bate 100% no replay real de EMP (Player1 vs [BOT]Facil, R1..R3 com carryover de destinoX/arma)', async () => {
    const c2_xml = '<choices equipe="2" raca="1" cenario="1" nasteroides="5" astx0="369" asty0="238" astf0="2" astx1="347" asty1="351" astf1="4" astx2="327" asty2="80" astf2="3" astx3="163" asty3="98" astf3="2" astx4="327" asty4="150" astf4="5" n1="2" n2="5" n3="5" n1a1="1" n1a2="4" n2a1="4" n2a2="2" n3a1="4" n3a2="2" />';
    const c1_xml = '<choices equipe="1" raca="1" cenario="1" nasteroides="2" astx0="257" asty0="253" astf0="5" astx1="58" asty1="255" astf1="3" n1="1" n2="3" n3="5" n1a1="1" n1a2="2" n2a1="2" n2a2="7" n3a1="6" n3a2="7" />';
    const c1 = validate_choices(c1_xml, { expected_team: 1 }).data;
    const c2 = validate_choices(c2_xml, { expected_team: 2 }).data;

    const raw_turns = [
      {
        p1: '<jogada tY3="" tX3="" arma3="0" R3="-69.6582013900213" Y3="144.45" X3="153.55" tY2="494.75" tX2="634.85" arma2="2" R2="-48.8648889730783" Y2="73.15" X2="77" tY1="512.25" tX1="655.9" arma1="1" R1="-89.8252330349618" Y1="42.85" X1="462" player="1" />',
        p2: '<jogada player="2" X4="597" Y4="441" R4="-183" arma4="1" tX4="41" tY4="124" X5="632" Y5="488" R5="-230" arma5="4" tX5="41" tY5="43" X6="622" Y6="385" R6="-211" arma6="2" tX6="60" tY6="43" />',
      },
      {
        p1: '<jogada tY3="" tX3="" arma3="7" R3="-97.3274343548968" Y3="126.65" X3="270.3" tY2="439.45" tX2="605.85" arma2="2" R2="10.6139933581427" Y2="254.45" X2="41" tY1="513" tX1="638.15" arma1="1" R1="-56.1910083857439" Y1="176.85" X1="659.65" player="1" />',
        p2: '<jogada player="2" X4="523" Y4="395" R4="-237" arma4="4" tX4="437" tY4="43" X5="608" Y5="470" R5="-231" arma5="4" tX5="77" tY5="97" X6="631" Y6="352" R6="-165" arma6="4" tX6="391" tY6="43" />',
      },
      {
        // Round 3: Nave 3 sob EMP reenvia carryover (270.3, 126.65) com arma3="0" (clicou Não atirar)
        p1: '<jogada player="1" X1="655.1" Y1="172.85" R1="-56.19" arma1="0" tX1="" tY1="" X2="41" Y2="248.8" R2="10.61" arma2="0" tX2="" tY2="" X3="270.3" Y3="126.65" R3="-97.32" arma3="0" tX3="" tY3="" />',
        p2: '<jogada player="2" X4="523" Y4="395" R4="-237" arma4="0" tX4="" tY4="" X5="608" Y5="470" R5="-231" arma5="0" tX5="" tY5="" X6="631" Y6="352" R6="-165" arma6="0" tX6="" tY6="" />',
      },
    ];

    const eng = new BattleEngine({ team1_choices: c1, team2_choices: c2 });
    const turns = [];
    for (let t = 0; t < raw_turns.length; t += 1) {
      const v1 = validate_moves(raw_turns[t].p1, { expected_team: 1, engine: eng });
      const v2 = validate_moves(raw_turns[t].p2, { expected_team: 2, engine: eng });
      assert.equal(v1.ok, true, `EMP real R${t + 1} P1 falhou: ${v1.code} ${v1.reason}`);
      assert.equal(v2.ok, true, `EMP real R${t + 1} P2 falhou: ${v2.code} ${v2.reason}`);
      turns.push({ team1_moves: v1.data.moves, team2_moves: v2.data.moves });
      eng.resolve_turn(v1.data.moves, v2.data.moves);
    }

    const oracle = await run_ruffle_oracle({ team1_choices: c1, team2_choices: c2, turns, post_turn_wait_frames: 30 });
    assert.equal(oracle.states.length, turns.length);
    const eng2 = new BattleEngine({ team1_choices: c1, team2_choices: c2 });
    for (let t = 0; t < turns.length; t += 1) {
      eng2.resolve_turn(turns[t].team1_moves, turns[t].team2_moves);
      assert_states_match(eng2.get_snapshot().ships, oracle.states[t].ships, `EMPReal R${t + 1}`);
    }
  });

  it('bate 100% em thorvarium1.3.swf (v1: armas 1..6 e Mina = arma 4)', async () => {
    const c1 = validate_choices('<choices equipe="1" n1="3" n2="2" n3="4" n1a1="4" n1a2="1" n2a1="2" n2a2="3" n3a1="5" n3a2="1" />', { expected_team: 1, version: 'v1' }).data;
    const c2 = validate_choices('<choices equipe="2" n1="3" n2="2" n3="4" n1a1="1" n1a2="2" n2a1="4" n2a2="1" n3a1="2" n3a2="3" />', { expected_team: 2, version: 'v1' }).data;

    const eng = new BattleEngine({ team1_choices: c1, team2_choices: c2, version: 'v1' });
    const turns = [];
    // Round 1: caminhos limpos com Mina (arma 4), Laser (arma 1), Torpedo (arma 2) e Cloak (arma 5)
    const r1_p1 = build_moves_xml({
      player: 1,
      moves: [
        { ship_id: 1, x: 260, y: 120, rotation: 45, arma: 4, tx: 0, ty: 0 },
        { ship_id: 2, x: 160, y: 60, rotation: 30, arma: 2, tx: 520, ty: 400 },
        { ship_id: 3, x: 80, y: 240, rotation: 60, arma: 5, tx: 0, ty: 0 },
      ],
    });
    const r1_p2 = build_moves_xml({
      player: 2,
      moves: [
        { ship_id: 4, x: 520, y: 400, rotation: -135, arma: 1, tx: 260, ty: 120 },
        { ship_id: 5, x: 560, y: 460, rotation: -150, arma: 4, tx: 0, ty: 0 },
        { ship_id: 6, x: 580, y: 310, rotation: -120, arma: 2, tx: 260, ty: 120 },
      ],
    });
    const v1 = validate_moves(r1_p1, { expected_team: 1, engine: eng, version: 'v1' });
    const v2 = validate_moves(r1_p2, { expected_team: 2, engine: eng, version: 'v1' });
    assert.equal(v1.ok, true, v1.reason);
    assert.equal(v2.ok, true, v2.reason);
    turns.push({ team1_moves: v1.data.moves, team2_moves: v2.data.moves });
    eng.resolve_turn(v1.data.moves, v2.data.moves);

    const oracle = await run_ruffle_oracle({
      swf_path: SWF_V13,
      team1_choices: c1,
      team2_choices: c2,
      turns,
      post_turn_wait_frames: 30,
    });
    assert.equal(oracle.states.length, turns.length);
    assert_states_match(eng.get_snapshot().ships, oracle.states[0].ships, 'v1.3 R1');
  });
});
