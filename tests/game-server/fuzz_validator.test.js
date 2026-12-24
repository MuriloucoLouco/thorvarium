'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { BattleEngine } = require('../../src/game-server/engine/battle_engine.js');
const { validate_choices, validate_moves } = require('../../src/game-server/engine/validator.js');
const {
  ARENA,
  WEAPONS,
  generate_scenario,
  generate_black_hole_destinations,
} = require('../../src/bots/game_data.js');

function make_rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function build_choices_xml(equipe, raca, scenario, ships, version) {
  const parts = [`equipe="${equipe}"`];
  if (version === 'v2') {
    parts.push(`raca="${raca}"`, `cenario="${scenario.cenario}"`);
    if (scenario.cenario === 1) {
      parts.push(`nasteroides="${scenario.asteroids.length}"`);
      scenario.asteroids.forEach((a, idx) => {
        parts.push(`astx${idx}="${a.x}"`, `asty${idx}="${a.y}"`, `astf${idx}="${a.frame}"`);
      });
    } else if (scenario.cenario === 2 && scenario.black_hole) {
      parts.push(`bnx="${scenario.black_hole.x}"`, `bny="${scenario.black_hole.y}"`);
      for (let i = 1; i <= 6; i += 1) {
        parts.push(`pbx${i}="${scenario.black_hole.destinations[`pbx${i}`]}"`);
        parts.push(`pby${i}="${scenario.black_hole.destinations[`pby${i}`]}"`);
      }
    }
  }
  ships.forEach((s, idx) => {
    const k = idx + 1;
    parts.push(`n${k}="${s.model}"`, `n${k}a1="${s.arma1}"`, `n${k}a2="${s.arma2}"`);
  });
  return `<choices ${parts.join(' ')} />`;
}

// Simula o estado interno real do cliente Flash (destinoX/destinoY/arma/tiroX/tiroY que persistem
// entre rounds porque novoRound() nunca reseta esses campos).
function build_swf_jogada_xml(player, swf_state, bh_dests) {
  const offset = (player - 1) * 3;
  const parts = [`player="${player}"`];
  for (let k = 1; k <= 3; k += 1) {
    const id = offset + k;
    const st = swf_state.get(id);
    if (!st.alive) {
      // No SWF original, naves mortas podem ter atributos vazios ou últimos valores
      parts.push(`X${id}=""`, `Y${id}=""`, `R${id}=""`, `arma${id}=""`, `tX${id}=""`, `tY${id}=""`);
      continue;
    }
    parts.push(
      `X${id}="${st.destinoX}"`,
      `Y${id}="${st.destinoY}"`,
      `R${id}="${st.R}"`,
      `arma${id}="${st.arma}"`,
      `tX${id}="${st.tiroX}"`,
      `tY${id}="${st.tiroY}"`
    );
  }
  if (bh_dests) {
    for (let i = 1; i <= 6; i += 1) {
      parts.push(`pbx${i}="${bh_dests[`pbx${i}`]}"`, `pby${i}="${bh_dests[`pby${i}`]}"`);
    }
  }
  return `<jogada ${parts.join(' ')} />`;
}

describe('fuzzer caótico: protocolo real do SWF (carryover) vs validator + BattleEngine', () => {
  it('aceita 100% das jogadas legítimas em 30 partidas caóticas (v1 e v2, EMP, Buraco Negro, Cloak, timer estourado)', () => {
    let total_turns = 0;

    for (let match = 0; match < 30; match += 1) {
      const rng = make_rng(1000 + match * 7919);
      const version = match < 10 ? 'v1' : 'v2';
      const max_weapon = version === 'v1' ? 6 : 8;
      const cenario = version === 'v1' ? 0 : match % 3;

      const make_ships = () => {
        const list = [];
        for (let k = 0; k < 3; k += 1) {
          const model = 1 + Math.floor(rng() * 5);
          // Garante alta incidência de EMP (7), Cloak (5), Autodestruct (6), Mina/Shield (4)
          const pool_weapons = version === 'v1' ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 7, 8];
          const a1 = pool_weapons[Math.floor(rng() * pool_weapons.length)];
          let a2 = pool_weapons[Math.floor(rng() * pool_weapons.length)];
          if (a2 === a1) a2 = (a1 % max_weapon) + 1;
          list.push({ model, arma1: a1, arma2: a2 });
        }
        return list;
      };

      const sc1 = generate_scenario(cenario, rng);
      const sc2 = generate_scenario(cenario, rng);
      const xml_c1 = build_choices_xml(1, 1 + Math.floor(rng() * 4), sc1, make_ships(), version);
      const xml_c2 = build_choices_xml(2, 1 + Math.floor(rng() * 4), sc2, make_ships(), version);

      const vc1 = validate_choices(xml_c1, { expected_team: 1, version });
      const vc2 = validate_choices(xml_c2, { expected_team: 2, version });
      assert.equal(vc1.ok, true, `match=${match} c1 falhou: ${vc1.code} ${vc1.reason}`);
      assert.equal(vc2.ok, true, `match=${match} c2 falhou: ${vc2.code} ${vc2.reason}`);

      const eng = new BattleEngine({ team1_choices: vc1.data, team2_choices: vc2.data, version });

      // Estado persistente no cliente Flash (destinoX/Y/arma/tiroX/Y NÃO zeram no novoRound)
      const swf_state = new Map();
      for (let id = 1; id <= 6; id += 1) {
        const s = eng.ships.get(id);
        swf_state.set(id, {
          alive: true,
          destinoX: s.x,
          destinoY: s.y,
          R: s.rotation,
          arma: 0,
          tiroX: '',
          tiroY: '',
        });
      }

      for (let round = 0; round < 10 && !eng.outcome; round += 1) {
        // Atualiza estado do cliente Flash como um jogador caótico (às vezes clica, às vezes deixa timer estourar)
        for (let id = 1; id <= 6; id += 1) {
          const s = eng.ships.get(id);
          const st = swf_state.get(id);
          st.alive = s.alive;
          if (!s.alive) continue;

          const timer_expired_untouched = rng() < 0.3; // 30% das vezes o jogador não clica na nave
          if (timer_expired_untouched) {
            // Mantém destinoX/destinoY/arma exatos do turno anterior (carryover puro!)
            continue;
          }

          if (s.disabled) {
            // Com EMP, naveclick pula etapa 1 (não muda destinoX/destinoY), só pode clicar naoAtira (arma=0)
            st.arma = 0;
            continue;
          }

          // Nave ativa clicada: move até 100% da velocidade (inclusive bordas da arena)
          const angle = rng() * Math.PI * 2;
          const dist = rng() * s.speed;
          st.destinoX = Math.round(clamp(s.x + Math.cos(angle) * dist, ARENA.min_x, ARENA.max_x) * 20) / 20;
          st.destinoY = Math.round(clamp(s.y + Math.sin(angle) * dist, ARENA.min_y, ARENA.max_y) * 20) / 20;
          st.R = (rng() * 360) - 180;

          // Escolhe arma válida (respeitando UI de podeinvisivel)
          const opts = [0];
          if (s.arma1 !== WEAPONS.CLOAK || s.can_cloak) opts.push(s.arma1);
          if (s.arma2 !== WEAPONS.CLOAK || s.can_cloak) opts.push(s.arma2);
          st.arma = opts[Math.floor(rng() * opts.length)];
          st.tiroX = st.arma ? Math.round((ARENA.min_x + rng() * ARENA.width) * 20) / 20 : '';
          st.tiroY = st.arma ? Math.round((ARENA.min_y + rng() * ARENA.height) * 20) / 20 : '';
        }

        const bh = version === 'v2' && cenario === 2 ? generate_black_hole_destinations(rng) : null;
        const xml_m1 = build_swf_jogada_xml(1, swf_state, bh);
        const xml_m2 = build_swf_jogada_xml(2, swf_state, null);

        const vm1 = validate_moves(xml_m1, { expected_team: 1, engine: eng, version });
        assert.equal(vm1.ok, true, `match=${match} (${version}) R${round + 1} P1 falso positivo: ${vm1.code} - ${vm1.reason}`);
        const vm2 = validate_moves(xml_m2, { expected_team: 2, engine: eng, version });
        assert.equal(vm2.ok, true, `match=${match} (${version}) R${round + 1} P2 falso positivo: ${vm2.code} - ${vm2.reason}`);

        eng.resolve_turn(vm1.data.moves, vm2.data.moves, vm1.data.black_hole_destinations);
        total_turns += 1;
      }
    }

    assert.ok(total_turns >= 100, `Esperava ao menos 100 turnos fuzzados, rodou ${total_turns}`);
  });

  it('bloqueia 100% das mutações adversariais e payloads malformados sem lançar exceções', () => {
    const rng = make_rng(424242);
    const bad_inputs = [
      '',
      'not xml at all',
      '<jogada />',
      '<jogada player="3" />',
      '<jogada player="1" X1="NaN" Y1="50" R1="0" arma1="1" X2="50" Y2="50" R2="0" arma2="0" X3="50" Y3="50" R3="0" arma3="0" />',
      '<jogada player="1" X1="Infinity" Y1="50" R1="0" arma1="1" X2="50" Y2="50" R2="0" arma2="0" X3="50" Y3="50" R3="0" arma3="0" />',
      '<jogada player="1" X1="-999" Y1="50" R1="0" arma1="1" X2="50" Y2="50" R2="0" arma2="0" X3="50" Y3="50" R3="0" arma3="0" />',
      '<jogada player="1" X1="100" Y1="100" R1="0" arma1="99" X2="50" Y2="50" R2="0" arma2="0" X3="50" Y3="50" R3="0" arma3="0" />',
    ];

    for (const raw of bad_inputs) {
      const res = validate_moves(raw, { expected_team: 1, version: 'v2' });
      assert.equal(res.ok, false, `Deveria rejeitar: ${raw}`);
      const res_c = validate_choices(raw, { expected_team: 1, version: 'v2' });
      assert.equal(res_c.ok, false, `Deveria rejeitar choices: ${raw}`);
    }

    // Mutação adversarial sobre estado real de EMP / Cloak / Speed
    const c1 = validate_choices(
      '<choices equipe="1" raca="1" cenario="0" n1="5" n2="5" n3="5" n1a1="7" n1a2="5" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />',
      { expected_team: 1 }
    ).data;
    const c2 = validate_choices(
      '<choices equipe="2" raca="2" cenario="0" n1="5" n2="5" n3="5" n1a1="1" n1a2="2" n2a1="1" n2a2="2" n3a1="1" n3a2="2" />',
      { expected_team: 2 }
    ).data;
    const eng = new BattleEngine({ team1_choices: c1, team2_choices: c2 });

    // Round 1: Nave 1 dispara EMP (fica disabled) e Nave 2 move 80px
    const s1 = eng.ships.get(1);
    const s2 = eng.ships.get(2);
    const s3 = eng.ships.get(3);
    eng.resolve_turn(
      [
        { ship_id: 1, x: s1.x + 100, y: s1.y, rotation: 0, arma: WEAPONS.EMP, tx: 0, ty: 0 },
        { ship_id: 2, x: s2.x + 80, y: s2.y, rotation: 0, arma: 0, tx: 0, ty: 0 },
        { ship_id: 3, x: s3.x, y: s3.y, rotation: 0, arma: 0, tx: 0, ty: 0 },
      ],
      [4, 5, 6].map((id) => ({ ship_id: id, x: eng.ships.get(id).x, y: eng.ships.get(id).y, rotation: 0, arma: 0, tx: 0, ty: 0 }))
    );

    assert.equal(eng.ships.get(1).disabled, true);

    // Cheater 1: tenta mover nave desabilitada para um NOVO destino (+50px)
    const cheat_emp_move = `<jogada player="1" X1="${eng.ships.get(1).x + 50}" Y1="${eng.ships.get(1).y}" R1="0" arma1="0" X2="${eng.ships.get(2).x}" Y2="${eng.ships.get(2).y}" R2="0" arma2="0" X3="${eng.ships.get(3).x}" Y3="${eng.ships.get(3).y}" R3="0" arma3="0" />`;
    assert.equal(validate_moves(cheat_emp_move, { expected_team: 1, engine: eng }).code, 'disabled_ship_acted');

    // Cheater 2: tenta trocar arma da nave desabilitada (estava com EMP=7, tenta mudar para Cloak=5)
    const cheat_emp_swap = `<jogada player="1" X1="${eng.ships.get(1).last_dest_x}" Y1="${eng.ships.get(1).last_dest_y}" R1="0" arma1="5" X2="${eng.ships.get(2).x}" Y2="${eng.ships.get(2).y}" R2="0" arma2="0" X3="${eng.ships.get(3).x}" Y3="${eng.ships.get(3).y}" R3="0" arma3="0" />`;
    assert.equal(validate_moves(cheat_emp_swap, { expected_team: 1, engine: eng }).code, 'disabled_ship_acted');

    // Cheater 3: 50 mutações aleatórias de teleporte na nave 2
    for (let k = 0; k < 50; k += 1) {
      const far_x = Math.min(ARENA.max_x, eng.ships.get(2).x + 150 + Math.floor(rng() * 200));
      const cheat_tp = `<jogada player="1" X1="${eng.ships.get(1).last_dest_x}" Y1="${eng.ships.get(1).last_dest_y}" R1="0" arma1="0" X2="${far_x}" Y2="${eng.ships.get(2).y}" R2="0" arma2="0" X3="${eng.ships.get(3).x}" Y3="${eng.ships.get(3).y}" R3="0" arma3="0" />`;
      assert.equal(validate_moves(cheat_tp, { expected_team: 1, engine: eng }).code, 'speed_exceeded');
    }
  });
});
