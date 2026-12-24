#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parse_swf, serialize_swf } = require('../src/shared/swf_patcher.js');

const RUFFLE_BIN = process.env.RUFFLE_BIN || '';
const DEFAULT_SWF = path.resolve(__dirname, '../swf/patched/thorvarium2.swf');

const TAG_SHOW_FRAME = 1;
const TAG_DO_ACTION = 12;
const TAG_DEFINE_SPRITE = 39;

// AVM1 bytecode assembler helpers (SWF5 compatible)
function push_str(s) {
  const b = Buffer.from(String(s), 'latin1');
  const len = 1 + b.length + 1;
  const out = Buffer.allocUnsafe(3 + len);
  out[0] = 0x96; // ActionPush
  out.writeUInt16LE(len, 1);
  out[3] = 0x00; // string
  b.copy(out, 4);
  out[4 + b.length] = 0x00;
  return out;
}

function push_int(n) {
  const out = Buffer.allocUnsafe(8);
  out[0] = 0x96;
  out.writeUInt16LE(5, 1);
  out[3] = 0x07; // int32
  out.writeInt32LE(n | 0, 4);
  return out;
}

function push_double(n) {
  const out = Buffer.allocUnsafe(12);
  out[0] = 0x96;
  out.writeUInt16LE(9, 1);
  out[3] = 0x06; // SWF double (swapped 32-bit halves)
  const tmp = Buffer.allocUnsafe(8);
  tmp.writeDoubleLE(n, 0);
  tmp.copy(out, 4, 4, 8);
  tmp.copy(out, 8, 0, 4);
  return out;
}

function push_num(n) {
  if (Number.isInteger(n) && n >= -2147483648 && n <= 2147483647) {
    return push_int(n);
  }
  return push_double(n);
}

function op(code) {
  return Buffer.from([code]);
}

function goto_frame(frame_1based) {
  const out = Buffer.allocUnsafe(5);
  out[0] = 0x81; // ActionGotoFrame
  out.writeUInt16LE(2, 1);
  out.writeUInt16LE(frame_1based - 1, 3);
  return out;
}

function set_var_num(name, val) {
  return Buffer.concat([push_str(name), push_num(val), op(0x1d)]);
}

function set_var_str(name, val) {
  return Buffer.concat([push_str(name), push_str(val), op(0x1d)]);
}

function call_fn(name, arg_buffers = []) {
  // AVM1: push args in reverse order, push numArgs, push fnName, CallFunction (0x3d), Pop (0x17)
  const parts = [];
  for (let i = arg_buffers.length - 1; i >= 0; i -= 1) {
    parts.push(arg_buffers[i]);
  }
  parts.push(push_int(arg_buffers.length), push_str(name), op(0x3d), op(0x17));
  return Buffer.concat(parts);
}

function call_method(obj_buf, method_name, arg_buffers = [], pop = true) {
  const parts = [];
  for (let i = arg_buffers.length - 1; i >= 0; i -= 1) {
    parts.push(arg_buffers[i]);
  }
  parts.push(push_int(arg_buffers.length), obj_buf, push_str(method_name), op(0x52));
  if (pop) parts.push(op(0x17));
  return Buffer.concat(parts);
}

function get_var(name) {
  return Buffer.concat([push_str(name), op(0x1c)]);
}

function get_member(obj_buf, prop) {
  return Buffer.concat([obj_buf, push_str(prop), op(0x4e)]);
}

function set_member(obj_buf, prop, val_buf) {
  return Buffer.concat([obj_buf, push_str(prop), val_buf, op(0x4f)]);
}

function add2(a, b) {
  return Buffer.concat([a, b, op(0x47)]);
}

function concat_str_exprs(exprs) {
  let acc = exprs[0];
  for (let i = 1; i < exprs.length; i += 1) {
    acc = add2(acc, exprs[i]);
  }
  return acc;
}

function build_branch_if(cond_buf, body_buf) {
  // If (!cond) jump past body
  const jump = Buffer.allocUnsafe(5);
  jump[0] = 0x9d; // ActionIf
  jump.writeUInt16LE(2, 1);
  jump.writeInt16LE(body_buf.length, 3);
  return Buffer.concat([cond_buf, op(0x12), jump, body_buf]);
}

function build_if_else(cond_buf, then_buf, else_buf) {
  const jmp_end = Buffer.allocUnsafe(5);
  jmp_end[0] = 0x99; // ActionJump
  jmp_end.writeUInt16LE(2, 1);
  jmp_end.writeInt16LE(else_buf.length, 3);
  const then_with_jmp = Buffer.concat([then_buf, jmp_end]);

  const if_skip = Buffer.allocUnsafe(5);
  if_skip[0] = 0x9d;
  if_skip.writeUInt16LE(2, 1);
  if_skip.writeInt16LE(then_with_jmp.length, 3);

  return Buffer.concat([cond_buf, op(0x12), if_skip, then_with_jmp, else_buf]);
}

/**
 * Monta um XML combinado `<jogada ... />` para `efetuaJogada()` contendo os atributos
 * das 6 naves (team1 + team2) e eventuais destinos de buraco negro.
 */
function build_combined_jogada_xml(t1_moves, t2_moves, black_hole_dests = null) {
  const parts = ['<jogada'];
  for (const m of [...t1_moves, ...t2_moves]) {
    const i = m.ship_id;
    parts.push(` X${i}="${m.x}" Y${i}="${m.y}" R${i}="${m.rotation}" arma${i}="${m.arma}" tX${i}="${m.tx}" tY${i}="${m.ty}"`);
  }
  if (black_hole_dests) {
    for (let i = 1; i <= 6; i += 1) {
      parts.push(` pbx${i}="${black_hole_dests[`pbx${i}`]}" pby${i}="${black_hole_dests[`pby${i}`]}"`);
    }
  }
  parts.push(' />');
  return parts.join('');
}

/**
 * Gera o bytecode AVM1 que inicializa constantes e escolhas da partida antes do tag#767 (frame 145).
 */
function build_setup_doaction(team1_choices, team2_choices, turns_xml, post_turn_wait_frames) {
  const parts = [
    // Constantes do frame 133
    set_var_num('LARGURA', 620),
    set_var_num('ALTURA', 470),
    set_var_num('CX0', 41),
    set_var_num('CY0', 43),
    set_var_num('TEQUIPE', 3),
    set_var_num('NNAVES', 6),
    set_var_num('UNIDADEESPACO', 30),
    set_var_num('UNIDADEENERGIA', 100),
    set_var_num('VTORPEDO', 10),
    set_var_num('DANOTORPEDO', 300),
    set_var_num('DANOGRANADA', 200),
    set_var_num('DANOASTEROIDE', 20),
    set_var_num('DANOLASER', 20),
    set_var_num('DANOAUTODESTRUCT', 800),
    set_var_num('equipe', 1),
    set_var_num('raca', team1_choices.raca || 1),
    set_var_num('racae1', team1_choices.raca || 1),
    set_var_num('racae2', team2_choices.raca || 2),
  ];

  // Escolhas das naves
  for (let k = 1; k <= 3; k += 1) {
    const s1 = team1_choices.ships[k - 1];
    const s2 = team2_choices.ships[k - 1];
    parts.push(
      set_var_num(`modeloe1n${k}`, s1.model),
      set_var_num(`arma1e1n${k}`, s1.arma1),
      set_var_num(`arma2e1n${k}`, s1.arma2),
      set_var_num(`modeloe2n${k}`, s2.model),
      set_var_num(`arma1e2n${k}`, s2.arma1),
      set_var_num(`arma2e2n${k}`, s2.arma2)
    );
  }

  // Cenário (equipe 1 tem precedência como no SWF)
  const sc = (team1_choices.scenario && team1_choices.scenario.cenario !== 0)
    ? team1_choices.scenario
    : (team2_choices.scenario || { cenario: 0, asteroids: [], black_hole: null });

  parts.push(set_var_num('cenario', sc.cenario || 0));
  if (sc.cenario === 1 && Array.isArray(sc.asteroids)) {
    parts.push(set_var_num('nasteroides', sc.asteroids.length));
    sc.asteroids.forEach((ast, j) => {
      parts.push(
        set_var_num(`astx${j}`, ast.x),
        set_var_num(`asty${j}`, ast.y),
        set_var_num(`astf${j}`, ast.frame)
      );
    });
  } else if (sc.cenario === 2 && sc.black_hole) {
    parts.push(
      set_var_num('bnx', sc.black_hole.x),
      set_var_num('bny', sc.black_hole.y)
    );
    for (let i = 1; i <= 6; i += 1) {
      parts.push(
        set_var_num(`pbx${i}`, sc.black_hole.destinations[`pbx${i}`]),
        set_var_num(`pby${i}`, sc.black_hole.destinations[`pby${i}`])
      );
    }
  }

  // Variáveis do controlador do oráculo
  parts.push(
    set_var_num('__oracle_idx', 0),
    set_var_num('__oracle_total', turns_xml.length),
    set_var_num('__oracle_wait', 1),
    set_var_num('__oracle_post_wait', post_turn_wait_frames),
    set_var_num('__oracle_phase', 0) // 0=start_turn, 1=running_turn, 2=post_turn_wait, 3=done
  );

  turns_xml.forEach((xml, idx) => {
    parts.push(set_var_str(`__oracle_turn_${idx}`, xml));
  });

  parts.push(op(0x00));
  return Buffer.concat(parts);
}

/**
 * Monta o bytecode AVM1 que faz `trace("ORACLE_STATE:" + ...)` com o estado exato de
 * todas as 6 naves na memória AVM1 do Ruffle.
 */
function build_trace_state_bytecode() {
  const root = get_var('_root');
  const exprs = [
    push_str('ORACLE_STATE:'),
    get_member(root, 'round'),
  ];

  for (let i = 1; i <= 6; i += 1) {
    const nave = get_member(root, `nave${i}`);
    exprs.push(
      push_str(`|${i}:`),
      get_member(nave, '_x'),
      push_str(','),
      get_member(nave, '_y'),
      push_str(','),
      get_member(nave, '_rotation'),
      push_str(','),
      get_member(nave, 'resistencia'),
      push_str(','),
      get_member(nave, 'desligada'),
      push_str(','),
      get_member(nave, 'podeinvisivel'),
      push_str(','),
      get_member(nave, 'escudo')
    );
  }

  return Buffer.concat([concat_str_exprs(exprs), op(0x26)]); // ActionTrace
}

/**
 * Monta o bytecode do ticker do oráculo (injetado no frame 2 do Sprite_422 `esperafim`,
 * que roda 1 vez por frame enquanto `esperafim` está dando play!).
 */
function build_oracle_tick_doaction() {
  const root = get_var('_root');

  // Helper: new XML(_root["__oracle_turn_" + idx])
  const turn_xml_str = Buffer.concat([
    root,
    add2(push_str('__oracle_turn_'), get_member(root, '__oracle_idx')),
    op(0x4e), // GetMember
  ]);
  const new_xml_obj = Buffer.concat([
    turn_xml_str,
    push_int(1),
    push_str('XML'),
    op(0x40), // ActionNewObject
  ]);

  // Phase 0: se wait > 0 { wait--; } else { _root.jogadaXML = new XML(turn); atualiza pbx/pby se houver; efetuaJogada(_root.jogadaXML); phase = 1; }
  const update_bh_parts = [];
  for (let i = 1; i <= 6; i += 1) {
    const attrs = get_member(get_member(get_member(root, 'jogadaXML'), 'firstChild'), 'attributes');
    const pbx_val = get_member(attrs, `pbx${i}`);
    const pby_val = get_member(attrs, `pby${i}`);
    update_bh_parts.push(
      build_branch_if(
        pbx_val,
        Buffer.concat([
          set_member(root, `pbx${i}`, Buffer.concat([pbx_val, op(0x4a)])), // ToNumber
          set_member(root, `pby${i}`, Buffer.concat([pby_val, op(0x4a)])),
        ])
      )
    );
  }
  const start_next_turn = Buffer.concat([
    set_member(root, 'jogadaXML', new_xml_obj),
    ...update_bh_parts,
    call_method(root, 'efetuaJogada', [get_member(root, 'jogadaXML')], true),
    set_member(root, '__oracle_phase', push_int(1)),
  ]);
  const finish_all = Buffer.concat([
    push_str('ORACLE_DONE'),
    op(0x26),
    set_member(root, '__oracle_phase', push_int(3)),
  ]);
  const phase0_ready = build_if_else(
    Buffer.concat([get_member(root, '__oracle_idx'), get_member(root, '__oracle_total'), op(0x48)]), // idx < total
    start_next_turn,
    finish_all
  );
  const phase0_body = build_if_else(
    Buffer.concat([push_int(0), get_member(root, '__oracle_wait'), op(0x48)]), // 0 < wait
    set_member(root, '__oracle_wait', Buffer.concat([get_member(root, '__oracle_wait'), op(0x51)])), // wait--
    phase0_ready
  );

  // Phase 1: aguardando movedor voltar ao frame 1 (movedor._currentframe == 1)
  // Quando movedor._currentframe == 1 -> phase = 2, wait = post_wait
  const phase1_body = build_branch_if(
    Buffer.concat([get_member(get_member(root, 'movedor'), '_currentframe'), push_int(1), op(0x49)]),
    Buffer.concat([
      set_member(root, '__oracle_phase', push_int(2)),
      set_member(root, '__oracle_wait', get_member(root, '__oracle_post_wait')),
    ])
  );

  // Phase 2: espera post_wait frames pós-turno, então trace(ORACLE_STATE), idx++, phase = 0, wait = 1
  const phase2_done = Buffer.concat([
    build_trace_state_bytecode(),
    set_member(root, '__oracle_idx', Buffer.concat([get_member(root, '__oracle_idx'), op(0x50)])),
    set_member(root, '__oracle_phase', push_int(0)),
    set_member(root, '__oracle_wait', push_int(1)),
  ]);
  const phase2_body = build_if_else(
    Buffer.concat([push_int(0), get_member(root, '__oracle_wait'), op(0x48)]),
    set_member(root, '__oracle_wait', Buffer.concat([get_member(root, '__oracle_wait'), op(0x51)])),
    phase2_done
  );

  const check_p0 = build_branch_if(
    Buffer.concat([get_member(root, '__oracle_phase'), push_int(0), op(0x49)]),
    phase0_body
  );
  const check_p1 = build_branch_if(
    Buffer.concat([get_member(root, '__oracle_phase'), push_int(1), op(0x49)]),
    phase1_body
  );
  const check_p2 = build_branch_if(
    Buffer.concat([get_member(root, '__oracle_phase'), push_int(2), op(0x49)]),
    phase2_body
  );

  return Buffer.concat([check_p2, check_p1, check_p0, op(0x00)]);
}

function encode_tag(code, data) {
  if (data.length >= 0x3f) {
    const hdr = Buffer.allocUnsafe(6);
    hdr.writeUInt16LE((code << 6) | 0x3f, 0);
    hdr.writeUInt32LE(data.length, 2);
    return Buffer.concat([hdr, data]);
  }
  const hdr = Buffer.allocUnsafe(2);
  hdr.writeUInt16LE((code << 6) | data.length, 0);
  return Buffer.concat([hdr, data]);
}

function patch_sprite_422_for_oracle(sprite_data) {
  const sprite_id = sprite_data.readUInt16LE(0);
  const frame_count = sprite_data.readUInt16LE(2);
  // Substitui o conteúdo do Sprite_422 (`esperafim`) por um loop limpo de 2 frames:
  // Frame 1: Stop; Frame 2: oracle_tick; Frame 3: GotoFrame(2); Play;
  const f1 = Buffer.from([0x07, 0x00]); // Stop; End
  const f2 = build_oracle_tick_doaction();
  const f3 = Buffer.concat([goto_frame(2), op(0x06), op(0x00)]); // GotoFrame 2; Play; End

  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt16LE(sprite_id, 0);
  hdr.writeUInt16LE(frame_count, 2);

  return Buffer.concat([
    hdr,
    encode_tag(TAG_DO_ACTION, f1),
    encode_tag(TAG_SHOW_FRAME, Buffer.alloc(0)),
    encode_tag(TAG_DO_ACTION, f2),
    encode_tag(TAG_SHOW_FRAME, Buffer.alloc(0)),
    encode_tag(TAG_DO_ACTION, f3),
    encode_tag(TAG_SHOW_FRAME, Buffer.alloc(0)),
    encode_tag(0, Buffer.alloc(0)),
  ]);
}

function build_oracle_swf(swf_path, { team1_choices, team2_choices, turns, post_turn_wait_frames = 30 }) {
  const swf = parse_swf(fs.readFileSync(swf_path));
  const turns_xml = turns.map((t) => build_combined_jogada_xml(t.team1_moves, t.team2_moves, t.black_hole_destinations || null));

  // Auto-detecta o frame de batalha (`criaNave`) e o sprite ID de `esperafim` (v2: f145/422; 1.3: f143/274; 1.2: auto)
  let battle_frame = 145;
  let esperafim_id = 422;
  {
    let f = 1;
    for (const tag of swf.tags) {
      if (tag.code === TAG_DO_ACTION && tag.data.includes(Buffer.from('criaNave'))) {
        battle_frame = f;
      }
      if (tag.code === 26 && (tag.data[0] & 0x02) && tag.data.includes(Buffer.from('esperafim'))) {
        esperafim_id = tag.data.readUInt16LE(3);
      }
      if (tag.code === TAG_SHOW_FRAME) f += 1;
    }
  }

  const new_tags = [];
  let frame = 1;
  let injected_f1 = false;
  let injected_battle = false;
  let injected_start = false;

  for (const tag of swf.tags) {
    // No Frame 1: pula direto para o frame de batalha
    if (frame === 1 && !injected_f1 && tag.code === TAG_DO_ACTION) {
      injected_f1 = true;
      const jump_battle = Buffer.concat([goto_frame(battle_frame), op(0x06), op(0x00)]);
      new_tags.push({ code: TAG_DO_ACTION, data: jump_battle, long_header: jump_battle.length >= 0x3f });
      continue;
    }

    // Substitui o sprite `esperafim` pelo ticker do oráculo
    if (tag.code === TAG_DEFINE_SPRITE && tag.data.readUInt16LE(0) === esperafim_id) {
      const patched = patch_sprite_422_for_oracle(tag.data);
      new_tags.push({ code: TAG_DEFINE_SPRITE, data: patched, long_header: true });
      continue;
    }

    // Antes do tag DoAction do frame de batalha: injeta constantes + escolhas
    if (frame === battle_frame && !injected_battle && tag.code === TAG_DO_ACTION) {
      injected_battle = true;
      const setup = build_setup_doaction(team1_choices, team2_choices, turns_xml, post_turn_wait_frames);
      new_tags.push({ code: TAG_DO_ACTION, data: setup, long_header: setup.length >= 0x3f });
    }

    new_tags.push(tag);

    // No frame seguinte ao de batalha: dispara esperafim.gotoAndPlay(2) para iniciar o loop do oráculo
    if (frame === battle_frame + 1 && !injected_start && tag.code === TAG_DO_ACTION) {
      injected_start = true;
      const start_oracle = Buffer.concat([
        call_method(get_member(get_var('_root'), 'esperafim'), 'gotoAndPlay', [push_int(2)], true),
        op(0x00),
      ]);
      new_tags.push({ code: TAG_DO_ACTION, data: start_oracle, long_header: start_oracle.length >= 0x3f });
    }

    if (tag.code === TAG_SHOW_FRAME) {
      frame += 1;
    }
  }

  return serialize_swf({ ...swf, tags: new_tags });
}

function parse_oracle_line(line) {
  const idx = line.indexOf('ORACLE_STATE:');
  if (idx === -1) return null;
  const payload = line.slice(idx + 'ORACLE_STATE:'.length).trim();
  const parts = payload.split('|');
  const round = Number(parts[0]);
  const ships = [];
  for (let i = 1; i < parts.length; i += 1) {
    const [id_str, vals_str] = parts[i].split(':');
    const id = Number(id_str);
    const [x, y, r, hp, disabled, can_cloak, shield] = vals_str.split(',');
    const alive = x !== '' && x !== 'undefined' && Number.isFinite(Number(x));
    ships.push({
      id,
      alive,
      x: alive ? Number(x) : null,
      y: alive ? Number(y) : null,
      rotation: alive ? Number(r) : null,
      hp: alive ? Number(hp) : 0,
      disabled: disabled === 'true',
      can_cloak: can_cloak !== 'false',
      shield: shield === 'true',
    });
  }
  return { round, ships };
}

function run_ruffle_oracle({
  ruffle_bin = RUFFLE_BIN,
  swf_path = DEFAULT_SWF,
  team1_choices,
  team2_choices,
  turns,
  post_turn_wait_frames = 30,
  frame_rate = 240,
  timeout_ms = 15000,
}) {
  if (!ruffle_bin) {
    return Promise.reject(new Error('RUFFLE_BIN não configurado. Defina a variável de ambiente RUFFLE_BIN para rodar o oráculo.'));
  }
  return new Promise((resolve, reject) => {
    const tmp_swf = path.join(os.tmpdir(), `thor_oracle_${process.pid}_${Date.now()}.swf`);
    const swf_buf = build_oracle_swf(swf_path, {
      team1_choices,
      team2_choices,
      turns,
      post_turn_wait_frames,
    });
    fs.writeFileSync(tmp_swf, swf_buf);

    const states = [];
    const raw_traces = [];
    let settled = false;

    const proc = spawn(
      ruffle_bin,
      [
        '--frame-rate', String(frame_rate),
        '--tcp-connections', 'deny',
        '--no-gui',
        '--volume', '0',
        tmp_swf,
      ],
      {
        env: {
          ...process.env,
          RUST_LOG: 'avm_trace=info',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
      }
      try { fs.unlinkSync(tmp_swf); } catch (_) {}
      if (err) reject(err);
      else resolve({ states, raw_traces });
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timeout (${timeout_ms}ms) no Ruffle oracle. States=${states.length}, traces=${raw_traces.slice(-5).join(' | ')}`));
    }, timeout_ms);

    let buf = '';
    const on_chunk = (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        if (line.includes('avm_trace') || line.includes('ORACLE')) {
          raw_traces.push(line);
        }
        const st = parse_oracle_line(line);
        if (st) states.push(st);
        if (line.includes('ORACLE_DONE')) {
          finish(null);
          return;
        }
      }
    };

    proc.stdout.on('data', on_chunk);
    proc.stderr.on('data', on_chunk);
    proc.on('error', (err) => finish(err));
    proc.on('close', () => {
      if (!settled) finish(null);
    });
  });
}

module.exports = { run_ruffle_oracle, build_oracle_swf, parse_oracle_line };

if (require.main === module) {
  // Smoke test com o cenário real exato do Round 1 + Round 2 que divergiu na gravação!
  const { validate_choices, validate_moves } = require('../src/game-server/engine/validator.js');
  const c2_xml = '<choices equipe="2" raca="2" cenario="1" nasteroides="2" astx0="159" asty0="65" astf0="5" astx1="212" asty1="220" astf1="3" n1="1" n2="5" n3="5" n1a1="2" n1a2="1" n2a1="1" n2a2="2" n3a1="4" n3a2="1" />';
  const c1_xml = '<choices equipe="1" raca="1" cenario="1" nasteroides="2" astx0="370" asty0="303" astf0="2" astx1="275" asty1="145" astf1="4" n1="5" n2="3" n3="2" n1a1="2" n1a2="7" n2a1="1" n2a2="4" n3a1="3" n3a2="8" />';
  const m1r1 = '<jogada tY3="500" tX3="596.5" arma3="3" R3="179.325963102016" Y3="98.5" X3="41" tY2="43" tX2="41" arma2="1" R2="-36.5755726002855" Y2="135.5" X2="110.65" tY1="43" tX1="70.85" arma1="2" R1="71.3330857257798" Y1="43" X1="98.35" player="1" />';
  const m2r1 = '<jogada player="2" X4="391" Y4="488" R4="-264" arma4="1" tX4="41" tY4="156" X5="621" Y5="472" R5="-225" arma5="1" tX5="50" tY5="103" X6="636" Y6="425" R6="-225" arma6="1" tX6="41" tY6="116" />';
  const m1r2 = '<jogada tY3="91.2" tX3="67.6" arma3="8" R3="179.325963102016" Y3="91.15" X3="41" tY2="43" tX2="41" arma2="4" R2="169.548367056011" Y2="126.85" X2="106.3" tY1="43" tX1="70.85" arma1="7" R1="-50.403117215588" Y1="118.2" X1="189.6" player="1" />';
  const m2r2 = '<jogada player="2" X4="245" Y4="365" R4="-230" arma4="2" tX4="158" tY4="207" X5="584" Y5="448" R5="-237" arma5="2" tX5="42" tY5="89" X6="624" Y6="393" R6="-201" arma6="4" tX6="98" tY6="201" />';

  const t0 = Date.now();
  run_ruffle_oracle({
    team1_choices: validate_choices(c1_xml, { expected_team: 1 }).data,
    team2_choices: validate_choices(c2_xml, { expected_team: 2 }).data,
    turns: [
      { team1_moves: validate_moves(m1r1, { expected_team: 1 }).data.moves, team2_moves: validate_moves(m2r1, { expected_team: 2 }).data.moves },
      { team1_moves: validate_moves(m1r2, { expected_team: 1 }).data.moves, team2_moves: validate_moves(m2r2, { expected_team: 2 }).data.moves },
    ],
    post_turn_wait_frames: 30,
  })
    .then((res) => {
      console.log(`Oracle finished in ${Date.now() - t0}ms! States: ${res.states.length}`);
      for (const st of res.states) {
        console.log(`After round ${st.round - 1}:`, st.ships.map((s) => `#${s.id}(${s.alive ? `${s.x},${s.y} hp=${s.hp} dis=${s.disabled}` : 'DEAD'})`).join(' | '));
      }
    })
    .catch((err) => {
      console.error('Oracle failed:', err);
      process.exit(1);
    });
}
