'use strict';

const zlib = require('node:zlib');

const TAG_END = 0;
const TAG_DO_ACTION = 12;
const TAG_PLACE_OBJECT2 = 26;
const TAG_DEFINE_BUTTON2 = 34;
const TAG_DEFINE_SPRITE = 39;
const TAG_FILE_ATTRIBUTES = 69;

const ACTION_END = 0x00;
const ACTION_GET_VARIABLE = 0x1c;
const ACTION_SET_VARIABLE = 0x1d;
const ACTION_NEW_OBJECT = 0x40;
const ACTION_GET_MEMBER = 0x4e;
const ACTION_SET_MEMBER = 0x4f;
const ACTION_NEW_METHOD = 0x53;
const ACTION_CONSTANT_POOL = 0x88;
const ACTION_PUSH = 0x96;
const ACTION_DEFINE_FUNCTION = 0x9b;

function parse_swf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new Error('Arquivo SWF inválido.');
  }

  const sig = buffer.subarray(0, 3).toString('ascii');
  if (sig !== 'FWS' && sig !== 'CWS') {
    throw new Error(`Formato SWF não suportado: "${sig}".`);
  }

  const compressed = sig === 'CWS';
  const body = compressed ? zlib.inflateSync(buffer.subarray(8)) : buffer.subarray(8);

  const nbits = body[0] >> 3;
  const header_end = Math.ceil((5 + 4 * nbits) / 8) + 4;
  const header_fields = Buffer.from(body.subarray(0, header_end));

  const tags = [];
  let pos = header_end;
  while (pos + 2 <= body.length) {
    const h = body.readUInt16LE(pos);
    pos += 2;
    const code = h >> 6;
    let len = h & 0x3f;
    let long_header = false;
    if (len === 0x3f) {
      len = body.readUInt32LE(pos);
      pos += 4;
      long_header = true;
    }
    tags.push({ code, data: Buffer.from(body.subarray(pos, pos + len)), long_header });
    pos += len;
    if (code === TAG_END) break;
  }

  return { version: buffer[3], compressed, header_fields, tags };
}

function serialize_swf(swf) {
  const encoded_tags = swf.tags.map((tag) => {
    const len = tag.data.length;
    if (tag.long_header || len >= 0x3f) {
      const hdr = Buffer.allocUnsafe(6);
      hdr.writeUInt16LE((tag.code << 6) | 0x3f, 0);
      hdr.writeUInt32LE(len, 2);
      return Buffer.concat([hdr, tag.data]);
    }
    const hdr = Buffer.allocUnsafe(2);
    hdr.writeUInt16LE((tag.code << 6) | len, 0);
    return Buffer.concat([hdr, tag.data]);
  });

  const body = Buffer.concat([swf.header_fields, ...encoded_tags]);
  const prefix = Buffer.allocUnsafe(8);
  prefix.write(swf.compressed ? 'CWS' : 'FWS', 0, 3, 'ascii');
  prefix[3] = swf.version;
  prefix.writeUInt32LE(8 + body.length, 4);

  return Buffer.concat([prefix, swf.compressed ? zlib.deflateSync(body) : body]);
}

function parse_pool(buf) {
  const count = buf.readUInt16LE(0);
  const strings = [];
  let pos = 2;
  for (let i = 0; i < count; i += 1) {
    const nul = buf.indexOf(0, pos);
    strings.push(buf.subarray(pos, nul).toString('latin1'));
    pos = nul + 1;
  }
  return strings;
}

function encode_pool(strings) {
  const count_buf = Buffer.allocUnsafe(2);
  count_buf.writeUInt16LE(strings.length, 0);
  const parts = [count_buf];
  for (const s of strings) {
    parts.push(Buffer.from(s, 'latin1'), Buffer.from([0x00]));
  }
  const payload = Buffer.concat(parts);
  if (payload.length > 0xffff) {
    throw new Error('ConstantPool excedeu o limite de 65535 bytes do SWF.');
  }
  const hdr = Buffer.allocUnsafe(3);
  hdr[0] = ACTION_CONSTANT_POOL;
  hdr.writeUInt16LE(payload.length, 1);
  return Buffer.concat([hdr, payload]);
}

function encode_push_const(idx) {
  if (idx <= 0xff) {
    return Buffer.from([ACTION_PUSH, 0x02, 0x00, 0x08, idx]);
  }
  const buf = Buffer.allocUnsafe(6);
  buf[0] = ACTION_PUSH;
  buf.writeUInt16LE(3, 1);
  buf[3] = 0x09;
  buf.writeUInt16LE(idx, 4);
  return buf;
}

function encode_push_i32(val) {
  const buf = Buffer.allocUnsafe(8);
  buf[0] = ACTION_PUSH;
  buf.writeUInt16LE(5, 1);
  buf[3] = 0x07;
  buf.writeInt32LE(val, 4);
  return buf;
}

function encode_const_ref(idx) {
  if (idx <= 0xff) return Buffer.from([0x08, idx]);
  const buf = Buffer.allocUnsafe(3);
  buf[0] = 0x09;
  buf.writeUInt16LE(idx, 1);
  return buf;
}

function parse_push(payload, payload_offset, pool) {
  const items = [];
  let pos = 0;
  while (pos < payload.length) {
    const type = payload[pos++];
    if (type === 0) {
      const nul = payload.indexOf(0, pos);
      if (nul === -1) break;
      items.push({ kind: 'str', value: payload.subarray(pos, nul).toString('latin1') });
      pos = nul + 1;
    } else if (type === 1) {
      pos += 4;
      items.push({ kind: 'other' });
    } else if (type === 2 || type === 3) {
      items.push({ kind: 'other' });
    } else if (type === 4 || type === 5) {
      pos += 1;
      items.push({ kind: 'other' });
    } else if (type === 6) {
      pos += 8;
      items.push({ kind: 'other' });
    } else if (type === 7) {
      items.push({ kind: 'i32', value: payload.readInt32LE(pos), abs_offset: payload_offset + pos });
      pos += 4;
    } else if (type === 8) {
      const idx = payload[pos++];
      items.push({ kind: 'const', idx, value: pool[idx] });
    } else if (type === 9) {
      const idx = payload.readUInt16LE(pos);
      pos += 2;
      items.push({ kind: 'const', idx, value: pool[idx] });
    } else {
      break;
    }
  }
  return items;
}

function find_host_and_port(tags) {
  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DO_ACTION || tag.data[0] !== ACTION_CONSTANT_POOL) continue;

    const pool_len = tag.data.readUInt16LE(1);
    const pool_end = 3 + pool_len;
    const pool = parse_pool(tag.data.subarray(3, pool_end));
    if (!pool.includes('HOST') || !pool.includes('PORT')) continue;

    let host_idx = null;
    let port_offset = null;
    let port_value = null;
    let stack = [];

    let pos = pool_end;
    while (pos < tag.data.length) {
      const code = tag.data[pos++];
      let len = 0;
      let payload_offset = pos;
      if (code >= 0x80) {
        len = tag.data.readUInt16LE(pos);
        pos += 2;
        payload_offset = pos;
        pos += len;
      }

      if (code === ACTION_PUSH) {
        stack.push(...parse_push(tag.data.subarray(payload_offset, payload_offset + len), payload_offset, pool));
        if (stack.length > 4) stack = stack.slice(-4);
      } else if (code === ACTION_SET_VARIABLE && stack.length >= 2) {
        const name = stack[stack.length - 2];
        const val = stack[stack.length - 1];
        if (name.value === 'HOST' && val.kind === 'const' && host_idx === null) {
          host_idx = val.idx;
        } else if (name.value === 'PORT' && val.kind === 'i32' && port_offset === null) {
          port_offset = val.abs_offset;
          port_value = val.value;
        }
        stack = [];
      } else {
        stack = [];
      }

      if (code === ACTION_END) break;
    }

    if (host_idx !== null) {
      return { tag_index, pool, pool_end, host_idx, port_offset, port_value };
    }
  }

  throw new Error('Não foi possível localizar HOST/PORT neste SWF.');
}

// Aplica o fix de compatibilidade com Ruffle em FFDK.Session.prototype.init:
// substitui `this._socket = new Object.FFDK.Socket(this)` por
// `this._socket = new XMLSocket(); this._socket.__proto__ = Object.FFDK.Socket.prototype;
//  this._socket._session = this; this._socket._status = "closed";`
function apply_ruffle_fix(tags) {
  const required = [
    'this', '_socket', 'Object', 'FFDK', 'Socket',
    'prototype', 'XMLSocket', '__proto__', '_session', '_status', 'closed',
  ];

  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DO_ACTION || tag.data[0] !== ACTION_CONSTANT_POOL) continue;

    const pool_len = tag.data.readUInt16LE(1);
    const pool_end = 3 + pool_len;
    const pool = parse_pool(tag.data.subarray(3, pool_end));

    const idx = Object.create(null);
    let has_all = true;
    for (const name of required) {
      const i = pool.indexOf(name);
      if (i === -1) {
        has_all = false;
        break;
      }
      idx[name] = i;
    }
    if (!has_all) continue;

    // Padrão original: `this._socket = new Object.FFDK.Socket(this)` logo após DefineFunction("", 0, cs)
    const push_sock_this = Buffer.concat([encode_const_ref(idx._socket), encode_const_ref(idx.this)]);
    const push_1_obj = Buffer.concat([Buffer.from([0x07, 0x01, 0x00, 0x00, 0x00]), encode_const_ref(idx.Object)]);

    const orig_stmt = Buffer.concat([
      encode_push_const(idx.this),
      Buffer.from([ACTION_GET_VARIABLE]),
      Buffer.from([ACTION_PUSH, push_sock_this.length, 0x00]), push_sock_this,
      Buffer.from([ACTION_GET_VARIABLE]),
      Buffer.from([ACTION_PUSH, push_1_obj.length, 0x00]), push_1_obj,
      Buffer.from([ACTION_GET_VARIABLE]),
      encode_push_const(idx.FFDK),
      Buffer.from([ACTION_GET_MEMBER]),
      encode_push_const(idx.Socket),
      Buffer.from([ACTION_NEW_METHOD]),
      Buffer.from([ACTION_SET_MEMBER]),
    ]);

    const match_pos = tag.data.indexOf(orig_stmt, pool_end);
    if (match_pos === -1) {
      // Já patcheado anteriormente com o fix do Ruffle
      return false;
    }

    // Logo antes de match_pos está o ActionDefineFunction (0x9b, len=5, name="", numParams=0, codeSize)
    const def_pos = match_pos - 8;
    if (def_pos < pool_end || tag.data[def_pos] !== ACTION_DEFINE_FUNCTION || tag.data.readUInt16LE(def_pos + 1) !== 5) {
      throw new Error('Estrutura inesperada de FFDK.Session.prototype.init ao aplicar fix do Ruffle.');
    }

    const old_code_size = tag.data.readUInt16LE(def_pos + 6);

    const new_stmt = Buffer.concat([
      // this._socket = new XMLSocket();
      encode_push_const(idx.this), Buffer.from([ACTION_GET_VARIABLE]),
      encode_push_const(idx._socket),
      encode_push_i32(0),
      encode_push_const(idx.XMLSocket),
      Buffer.from([ACTION_NEW_OBJECT, ACTION_SET_MEMBER]),
      // this._socket.__proto__ = Object.FFDK.Socket.prototype;
      encode_push_const(idx.this), Buffer.from([ACTION_GET_VARIABLE]),
      encode_push_const(idx._socket), Buffer.from([ACTION_GET_MEMBER]),
      encode_push_const(idx.__proto__),
      encode_push_const(idx.Object), Buffer.from([ACTION_GET_VARIABLE]),
      encode_push_const(idx.FFDK), Buffer.from([ACTION_GET_MEMBER]),
      encode_push_const(idx.Socket), Buffer.from([ACTION_GET_MEMBER]),
      encode_push_const(idx.prototype), Buffer.from([ACTION_GET_MEMBER]),
      Buffer.from([ACTION_SET_MEMBER]),
      // this._socket._session = this;
      encode_push_const(idx.this), Buffer.from([ACTION_GET_VARIABLE]),
      encode_push_const(idx._socket), Buffer.from([ACTION_GET_MEMBER]),
      encode_push_const(idx._session),
      encode_push_const(idx.this), Buffer.from([ACTION_GET_VARIABLE]),
      Buffer.from([ACTION_SET_MEMBER]),
      // this._socket._status = "closed";
      encode_push_const(idx.this), Buffer.from([ACTION_GET_VARIABLE]),
      encode_push_const(idx._socket), Buffer.from([ACTION_GET_MEMBER]),
      encode_push_const(idx._status),
      encode_push_const(idx.closed),
      Buffer.from([ACTION_SET_MEMBER]),
    ]);

    const new_code_size = old_code_size + (new_stmt.length - orig_stmt.length);
    const before = Buffer.from(tag.data.subarray(0, match_pos));
    before.writeUInt16LE(new_code_size, def_pos + 6);
    const after = tag.data.subarray(match_pos + orig_stmt.length);
    const new_data = Buffer.concat([before, new_stmt, after]);

    tags[tag_index] = {
      code: TAG_DO_ACTION,
      data: new_data,
      long_header: new_data.length >= 0x3f,
    };

    return true;
  }

  return false;
}

const MAC_ROMAN_TO_LATIN1 = new Map([
  [0x87, 0xe1], // á
  [0x8b, 0xe3], // ã
  [0x90, 0xea], // ê
  [0x92, 0xed], // í
  [0x97, 0xf3], // ó
  [0xcc, 0xc3], // Ã
]);

// Mensagens exibidas localmente no chatbox (nunca enviadas ao servidor) que usam \n
// em vez de <BR>; no Ruffle o \n entre tags HTML é colapsado.
const LOCAL_HTML_NEWLINE_FIXES = new Map([
  ['</font>\n', '</font><BR>'],
  [' entrou na sala.</font>\n', ' entrou na sala.</font><BR>'],
  [' saiu da sala.</font>\n', ' saiu da sala.</font><BR>'],
  ['</font> para uma partida.</font>\n', '</font> para uma partida.</font><BR>'],
  ['<font color="#ff0000">Voc\xea n\xe3o pode desafiar sua pr\xf3pria esquadra.</font>\n', '<font color="#ff0000">Voc\xea n\xe3o pode desafiar sua pr\xf3pria esquadra.</font><BR>'],
  ['</font>.</font>\n', '</font>.</font><BR>'],
  ['</font> aguardando o inicio da partida...</font>\n', '</font> aguardando o inicio da partida...</font><BR>'],
  ['"><u>N\xc3O</u></a> para recusar.</font>\n', '"><u>N\xc3O</u></a> para recusar.</font><BR>'],
  ['<font color="#ff0000" size="12">Erro: O servidor caiu.</font>\nClique <a href="', '<font color="#ff0000" size="12">Erro: Conex\xe3o perdida com o servidor.</font><BR>Clique <a href="'],
]);

function mac_roman_to_latin1(str) {
  const buf = Buffer.from(str, 'latin1');
  let changed = false;
  for (let i = 0; i < buf.length; i += 1) {
    const mapped = MAC_ROMAN_TO_LATIN1.get(buf[i]);
    if (mapped !== undefined) {
      buf[i] = mapped;
      changed = true;
    }
  }
  return changed ? buf.toString('latin1') : str;
}

// Corrige bugs de texto do SWF original (MacRoman -> Latin-1 no v2, typo ">\" nos
// nomes da lista de Comandantes e quebras de linha HTML </font>\n -> </font><BR> no Ruffle).
function apply_text_fixes(tags) {
  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DO_ACTION || tag.data[0] !== ACTION_CONSTANT_POOL) continue;

    const pool_len = tag.data.readUInt16LE(1);
    const pool_end = 3 + pool_len;
    const pool = parse_pool(tag.data.subarray(3, pool_end));
    if (!pool.includes('chatbox') || !pool.includes('asfunction:seleciona,')) continue;

    const is_mac_roman = pool.some((s) => s.includes('Voc\x90') || s.includes('n\x8bo'));
    let changed = false;

    const updated_pool = pool.map((s) => {
      let next = is_mac_roman ? mac_roman_to_latin1(s) : s;
      if (next === '">\\') {
        next = '">';
      }
      if (LOCAL_HTML_NEWLINE_FIXES.has(next)) {
        next = LOCAL_HTML_NEWLINE_FIXES.get(next);
      }
      if (next !== s) changed = true;
      return next;
    });

    if (changed) {
      const tail = tag.data.subarray(pool_end);
      const new_data = Buffer.concat([encode_pool(updated_pool), tail]);
      tags[tag_index] = {
        code: TAG_DO_ACTION,
        data: new_data,
        long_header: new_data.length >= 0x3f,
      };
    }
    return changed;
  }

  return false;
}

// Corrige quebra de linha nos botões de envio de recado ingame (DefineButton2):
// o SWF concatena `</font>\n\n` diretamente em `_root.displayrecados` (HTML),
// e no Ruffle o `\n` entre tags HTML é colapsado.
function apply_recado_newline_fix(tags) {
  let any_changed = false;

  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DEFINE_BUTTON2 || tag.data.length < 5) continue;

    const action_offset = tag.data.readUInt16LE(3);
    if (action_offset === 0) continue;

    let pos = 3 + action_offset;
    const prefix = tag.data.subarray(0, pos);
    const rebuilt_actions = [];
    let tag_changed = false;

    while (pos + 4 <= tag.data.length) {
      const cond_action_size = tag.data.readUInt16LE(pos);
      const cond_end = cond_action_size === 0 ? tag.data.length : pos + cond_action_size;
      if (cond_end > tag.data.length) break;

      const cond_header = Buffer.from(tag.data.subarray(pos, pos + 4));
      const actions = tag.data.subarray(pos + 4, cond_end);

      if (actions.length >= 3 && actions[0] === ACTION_CONSTANT_POOL) {
        const pool_len = actions.readUInt16LE(1);
        const pool_end = 3 + pool_len;
        if (pool_end <= actions.length) {
          const pool = parse_pool(actions.subarray(3, pool_end));
          if (pool.includes('/system/recado:') && pool.includes('</font>\n\n')) {
            const updated_pool = pool.map((s) => (s === '</font>\n\n' ? '</font><BR>' : s));
            const new_actions = Buffer.concat([encode_pool(updated_pool), actions.subarray(pool_end)]);
            if (cond_action_size !== 0) {
              cond_header.writeUInt16LE(4 + new_actions.length, 0);
            }
            rebuilt_actions.push(cond_header, new_actions);
            tag_changed = true;
            if (cond_action_size === 0) break;
            pos = cond_end;
            continue;
          }
        }
      }

      rebuilt_actions.push(tag.data.subarray(pos, cond_end));
      if (cond_action_size === 0) break;
      pos = cond_end;
    }

    if (tag_changed) {
      const new_data = Buffer.concat([prefix, ...rebuilt_actions]);
      tags[tag_index] = {
        code: TAG_DEFINE_BUTTON2,
        data: new_data,
        long_header: new_data.length >= 0x3f,
      };
      any_changed = true;
    }
  }

  return any_changed;
}

// Remove o `chatbox = ""` no frame `chatroom` do thorvarium2.swf (bug do SWF original
// que apaga "Bem vindo a sala: Thorvarium2" e o MOTD ao final da animação da porta).
function apply_chatbox_preserve_fix(tags) {
  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DO_ACTION || tag.data[0] !== ACTION_CONSTANT_POOL) continue;

    const pool_len = tag.data.readUInt16LE(1);
    const pool_end = 3 + pool_len;
    const pool = parse_pool(tag.data.subarray(3, pool_end));
    if (!pool.includes('estoujogando') || !pool.includes('chatbox') || !pool.includes('')) continue;

    const chatbox_idx = pool.indexOf('chatbox');
    const empty_idx = pool.indexOf('');
    if (chatbox_idx > 0xff || empty_idx > 0xff) continue;

    // Padrão final: PUSH 'chatbox', ''; SETVAR; END
    const target_tail = Buffer.from([
      ACTION_PUSH, 0x04, 0x00, 0x08, chatbox_idx, 0x08, empty_idx,
      ACTION_SET_VARIABLE,
      ACTION_END,
    ]);

    if (tag.data.length > target_tail.length && tag.data.subarray(-target_tail.length).equals(target_tail)) {
      const new_data = Buffer.concat([
        tag.data.subarray(0, tag.data.length - target_tail.length),
        Buffer.from([ACTION_END]),
      ]);
      tags[tag_index] = {
        code: TAG_DO_ACTION,
        data: new_data,
        long_header: new_data.length >= 0x3f,
      };
      return true;
    }
  }
  return false;
}

// Sub-opção 2 (determinismo de torpedos): remove qualquer torpedo cujo `bola._y`
// ultrapasse 790 px (diagonal completa da arena 620x470 é ~778 px), evitando vazamento
// de projéteis durante o tempo de pensamento entre turnos sem alterar o alcance real.
function apply_torpedo_cleanup_fix(tags, swf_version) {
  const flag_size = swf_version >= 6 ? 4 : 2;
  let patched_any = false;

  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DEFINE_SPRITE || tag.data.length < 6) continue;

    // Percorre subtags do DefineSprite procurando PlaceObject2 com ClipActions contendo VTORPEDO + removeMovieClip
    const sprite_hdr = tag.data.subarray(0, 4);
    const subtags = [];
    let pos = 4;
    let sprite_changed = false;

    while (pos + 2 <= tag.data.length) {
      const h = tag.data.readUInt16LE(pos);
      pos += 2;
      const code = h >> 6;
      let len = h & 0x3f;
      let long_hdr = false;
      if (len === 0x3f) {
        len = tag.data.readUInt32LE(pos);
        pos += 4;
        long_hdr = true;
      }
      const data = tag.data.subarray(pos, pos + len);
      pos += len;

      if (code === TAG_PLACE_OBJECT2 && data.length > 10 && (data[0] & 0x80) !== 0) {
        // Localiza o ConstantPool do ClipAction dentro do PlaceObject2
        const pool_off = data.indexOf(Buffer.from([ACTION_CONSTANT_POOL]));
        if (pool_off >= 4 + flag_size * 2 && pool_off + 3 <= data.length) {
          const pool_len = data.readUInt16LE(pool_off + 1);
          const pool_end = pool_off + 3 + pool_len;
          if (pool_end <= data.length) {
            const pool = parse_pool(data.subarray(pool_off + 3, pool_end));
            const idx_parent = pool.indexOf('_parent');
            const idx_bola = pool.indexOf('bola');
            const idx_y = pool.indexOf('_y');
            const idx_remove = pool.indexOf('removeMovieClip');

            if (
              pool.includes('VTORPEDO') &&
              idx_parent !== -1 && idx_bola !== -1 && idx_y !== -1 && idx_remove !== -1 &&
              idx_parent <= 0xff && idx_bola <= 0xff && idx_y <= 0xff && idx_remove <= 0xff
            ) {
              // O campo actionSize (uint32) fica 4 bytes antes do pool_off
              const action_size_off = pool_off - 4;
              const orig_action_size = data.readUInt32LE(action_size_off);
              const action_end = pool_off + orig_action_size;
              if (action_end <= data.length && data[action_end - 1] === ACTION_END) {
                // Verifica idempotência: se 790 (0x16 0x03 0x00 0x00) já foi injetado
                const marker = Buffer.from([0x96, 0x05, 0x00, 0x07, 0x16, 0x03, 0x00, 0x00]);
                if (!data.subarray(pool_off, action_end).includes(marker)) {
                  // Bytecode: if (790 < _parent.bola._y) { _parent.removeMovieClip(); }
                  const body = Buffer.from([
                    0x96, 0x05, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, // Push 0 (numArgs)
                    0x96, 0x02, 0x00, 0x08, idx_parent,             // Push "_parent"
                    0x1c,                                           // GetVariable
                    0x96, 0x02, 0x00, 0x08, idx_remove,             // Push "removeMovieClip"
                    0x52,                                           // CallMethod
                    0x17,                                           // Pop
                  ]);
                  const check = Buffer.concat([
                    marker,                                         // Push 790
                    Buffer.from([
                      0x96, 0x02, 0x00, 0x08, idx_parent, 0x1c,     // _parent
                      0x96, 0x02, 0x00, 0x08, idx_bola, 0x4e,       // .bola
                      0x96, 0x02, 0x00, 0x08, idx_y, 0x4e,          // ._y
                      0x48,                                         // Less2 (790 < _parent.bola._y)
                      0x12,                                         // Not
                      0x9d, 0x02, 0x00, body.length & 0xff, (body.length >> 8) & 0xff, // If skip body
                    ]),
                    body,
                  ]);

                  const new_data = Buffer.concat([
                    data.subarray(0, action_end - 1),
                    check,
                    Buffer.from([ACTION_END]),
                    data.subarray(action_end),
                  ]);
                  new_data.writeUInt32LE(orig_action_size + check.length, action_size_off);
                  subtags.push({ code, data: new_data, long_hdr: true });
                  sprite_changed = true;
                  patched_any = true;
                  if (code === TAG_END) break;
                  continue;
                }
              }
            }
          }
        }
      }

      subtags.push({ code, data, long_hdr });
      if (code === TAG_END) break;
    }

    if (sprite_changed) {
      const encoded_subs = subtags.map((st) => {
        if (st.long_hdr || st.data.length >= 0x3f) {
          const hdr = Buffer.allocUnsafe(6);
          hdr.writeUInt16LE((st.code << 6) | 0x3f, 0);
          hdr.writeUInt32LE(st.data.length, 2);
          return Buffer.concat([hdr, st.data]);
        }
        const hdr = Buffer.allocUnsafe(2);
        hdr.writeUInt16LE((st.code << 6) | st.data.length, 0);
        return Buffer.concat([hdr, st.data]);
      });
      const new_sprite_data = Buffer.concat([sprite_hdr, ...encoded_subs]);
      tags[tag_index] = {
        code: TAG_DEFINE_SPRITE,
        data: new_sprite_data,
        long_header: true,
      };
    }
  }

  return patched_any;
}

// Corrige bug do timer (Sprite de contagem regressiva em 1.2/1.3/2):
// o SWF original testa `parseInt(displayminutos) <= 0 && parseInt(displaysegundos) <= 0`.
// Quando a aba fica em segundo plano (ex.: celular) e `displayminutos` cai para -1
// enquanto `sec` ainda está entre 1 e 59, a condição falha e o tempo fica negativo.
// Troca a condição por `displayminutos * 60 + sec <= 0` (mantendo o offset do If inicial).
function apply_timer_underflow_fix(tags) {
  let patched_any = false;

  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DEFINE_SPRITE || tag.data.length < 6) continue;

    const sprite_hdr = tag.data.subarray(0, 4);
    const subtags = [];
    let pos = 4;
    let sprite_changed = false;

    while (pos + 2 <= tag.data.length) {
      const h = tag.data.readUInt16LE(pos);
      pos += 2;
      const code = h >> 6;
      let len = h & 0x3f;
      let long_hdr = false;
      if (len === 0x3f) {
        len = tag.data.readUInt32LE(pos);
        pos += 4;
        long_hdr = true;
      }
      const data = tag.data.subarray(pos, pos + len);
      pos += len;

      if (code === TAG_DO_ACTION && data.length > 200 && data[0] === ACTION_CONSTANT_POOL) {
        const pool_len = data.readUInt16LE(1);
        const pool_end = 3 + pool_len;
        if (pool_end <= data.length) {
          const pool = parse_pool(data.subarray(3, pool_end));
          const idx_min = pool.indexOf('displayminutos');
          const idx_sec = pool.indexOf('sec');
          const idx_sstr = pool.indexOf('displaysegundos');
          const idx_parse = pool.indexOf('parseInt');
          if (
            pool.includes('MINUTOSESCOLHA') &&
            pool.includes('SEGUNDOSESCOLHA') &&
            idx_min !== -1 && idx_sec !== -1 && idx_sstr !== -1 && idx_parse !== -1 &&
            idx_min <= 0xff && idx_sec <= 0xff && idx_sstr <= 0xff && idx_parse <= 0xff
          ) {
            const zero_double = Buffer.from([0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
            const one_i32 = Buffer.from([0x07, 0x01, 0x00, 0x00, 0x00]);
            const orig_cond = Buffer.concat([
              Buffer.from([ACTION_PUSH, 0x0b, 0x00]), zero_double, Buffer.from([0x08, idx_min]),
              Buffer.from([ACTION_GET_VARIABLE]),
              Buffer.from([ACTION_PUSH, 0x07, 0x00]), one_i32, Buffer.from([0x08, idx_parse]),
              Buffer.from([0x3d, 0x48, 0x12, 0x4c, 0x12, 0x9d, 0x02, 0x00, 0x1d, 0x00, 0x17]),
              Buffer.from([ACTION_PUSH, 0x0b, 0x00]), zero_double, Buffer.from([0x08, idx_sstr]),
              Buffer.from([ACTION_GET_VARIABLE]),
              Buffer.from([ACTION_PUSH, 0x07, 0x00]), one_i32, Buffer.from([0x08, idx_parse]),
              Buffer.from([0x3d, 0x48, 0x12]),
            ]);

            const match_pos = data.indexOf(orig_cond, pool_end);
            if (match_pos !== -1) {
              // Substitui por: !(0 < displayminutos * 60 + sec)  ===  (displayminutos * 60 + sec <= 0)
              const new_cond = Buffer.concat([
                Buffer.from([ACTION_PUSH, 0x05, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00]), // Push 0
                Buffer.from([ACTION_PUSH, 0x02, 0x00, 0x08, idx_min, ACTION_GET_VARIABLE]), // displayminutos
                Buffer.from([ACTION_PUSH, 0x05, 0x00, 0x07, 0x3c, 0x00, 0x00, 0x00]), // Push 60
                Buffer.from([0x0c]), // Multiply
                Buffer.from([ACTION_PUSH, 0x02, 0x00, 0x08, idx_sec, ACTION_GET_VARIABLE]), // sec
                Buffer.from([0x47]), // Add2
                Buffer.from([0x48]), // Less2 (0 < total_sec)
                Buffer.from([0x12]), // Not (total_sec <= 0)
              ]);

              const delta = new_cond.length - orig_cond.length;
              const new_data = Buffer.concat([
                data.subarray(0, match_pos),
                new_cond,
                data.subarray(match_pos + orig_cond.length),
              ]);

              // Ajusta o offset do `If` externo (`if (!timerdesligado)`) que pula até o fim do script
              const outer_if_pattern = Buffer.from([0x12, 0x12, 0x9d, 0x02, 0x00]);
              const outer_if_pos = new_data.indexOf(outer_if_pattern, pool_end);
              if (outer_if_pos !== -1 && outer_if_pos + 7 <= match_pos) {
                const old_skip = new_data.readInt16LE(outer_if_pos + 5);
                new_data.writeInt16LE(old_skip + delta, outer_if_pos + 5);
              }

              subtags.push({ code, data: new_data, long_hdr: new_data.length >= 0x3f });
              sprite_changed = true;
              patched_any = true;
              if (code === TAG_END) break;
              continue;
            }
          }
        }
      }

      subtags.push({ code, data, long_hdr });
      if (code === TAG_END) break;
    }

    if (sprite_changed) {
      const encoded_subs = subtags.map((st) => {
        if (st.long_hdr || st.data.length >= 0x3f) {
          const hdr = Buffer.allocUnsafe(6);
          hdr.writeUInt16LE((st.code << 6) | 0x3f, 0);
          hdr.writeUInt32LE(st.data.length, 2);
          return Buffer.concat([hdr, st.data]);
        }
        const hdr = Buffer.allocUnsafe(2);
        hdr.writeUInt16LE((st.code << 6) | st.data.length, 0);
        return Buffer.concat([hdr, st.data]);
      });
      const new_sprite_data = Buffer.concat([sprite_hdr, ...encoded_subs]);
      tags[tag_index] = {
        code: TAG_DEFINE_SPRITE,
        data: new_sprite_data,
        long_header: true,
      };
    }
  }

  return patched_any;
}

// Corrige seleção de armas em dispositivos touch (sem `rollOver` / hover):
// Nos botões de arma (1.2/1.3: 6 botões; 2: 8 botões), o SWF original faz:
//   on (rollOver) { display.gotoAndStop("e" + _parent.equipe + "r" + _parent.raca + "-aX"); }
//   on (release)  { display.nextFrame(); gotoAndStop("aX"); }
// No celular não há hover, então `display` permanece em `-a0` (frame 1) e
// `display.nextFrame()` cai em `-aX` sem nunca atingir o frame seguinte que chama
// `_parent.escolheuArma()`. Prepende a ação de `rollOver` dentro de `on (release)`.
function apply_mobile_weapon_select_fix(tags) {
  let any_changed = false;

  for (let tag_index = 0; tag_index < tags.length; tag_index += 1) {
    const tag = tags[tag_index];
    if (tag.code !== TAG_DEFINE_BUTTON2 || tag.data.length < 5) continue;
    if (
      !tag.data.includes(Buffer.from('display')) ||
      !tag.data.includes(Buffer.from('nextFrame')) ||
      !tag.data.includes(Buffer.from('equipe')) ||
      !tag.data.includes(Buffer.from('-a'))
    ) {
      continue;
    }

    const action_offset = tag.data.readUInt16LE(3);
    if (action_offset === 0) continue;

    let pos = 3 + action_offset;
    const prefix = tag.data.subarray(0, pos);
    const blocks = [];

    while (pos + 4 <= tag.data.length) {
      const cond_action_size = tag.data.readUInt16LE(pos);
      const cond_flags = tag.data.readUInt16LE(pos + 2);
      const cond_end = cond_action_size === 0 ? tag.data.length : pos + cond_action_size;
      if (cond_end > tag.data.length) break;
      blocks.push({
        cond_action_size,
        cond_flags,
        actions: Buffer.from(tag.data.subarray(pos + 4, cond_end)),
      });
      if (cond_action_size === 0) break;
      pos = cond_end;
    }

    const rollover = blocks.find((b) => b.cond_flags === 0x01);
    const release = blocks.find((b) => b.cond_flags === 0x08);
    if (!rollover || !release) continue;
    if (rollover.actions.length < 2 || rollover.actions[rollover.actions.length - 1] !== ACTION_END) continue;
    // Idempotência: se `on (release)` já inclui `gotoAndStop`, já foi patcheado
    if (release.actions.includes(Buffer.from('gotoAndStop'))) continue;

    const rollover_body = rollover.actions.subarray(0, rollover.actions.length - 1);
    release.actions = Buffer.concat([rollover_body, release.actions]);

    const rebuilt = blocks.map((b, idx) => {
      const is_last = idx === blocks.length - 1;
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUInt16LE(is_last ? 0 : 4 + b.actions.length, 0);
      hdr.writeUInt16LE(b.cond_flags, 2);
      return Buffer.concat([hdr, b.actions]);
    });

    const new_data = Buffer.concat([prefix, ...rebuilt]);
    tags[tag_index] = {
      code: TAG_DEFINE_BUTTON2,
      data: new_data,
      long_header: new_data.length >= 0x3f,
    };
    any_changed = true;
  }

  return any_changed;
}

function patch_swf(buffer, { host, port } = {}) {
  if (typeof host !== 'string' || host.length === 0 || host.includes('\0')) {
    throw new Error('Host inválido.');
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Porta deve ser um inteiro entre 1 e 65535.');
  }

  const swf = parse_swf(buffer);
  const cfg = find_host_and_port(swf.tags);

  const old_host = cfg.pool[cfg.host_idx];
  const old_port = cfg.port_value;

  const new_pool = [...cfg.pool];
  new_pool[cfg.host_idx] = host;

  const tail = Buffer.from(swf.tags[cfg.tag_index].data.subarray(cfg.pool_end));
  if (port !== undefined && cfg.port_offset !== null) {
    tail.writeInt32LE(port, cfg.port_offset - cfg.pool_end);
  }

  const new_data = Buffer.concat([encode_pool(new_pool), tail]);
  swf.tags[cfg.tag_index] = {
    code: TAG_DO_ACTION,
    data: new_data,
    long_header: new_data.length >= 0x3f,
  };

  // Aplica fix de compatibilidade com Ruffle e correções de texto/acentuação (idempotentes)
  const ruffle_fixed = apply_ruffle_fix(swf.tags);
  apply_text_fixes(swf.tags);
  apply_recado_newline_fix(swf.tags);
  apply_chatbox_preserve_fix(swf.tags);
  apply_torpedo_cleanup_fix(swf.tags, swf.version);
  apply_timer_underflow_fix(swf.tags);
  apply_mobile_weapon_select_fix(swf.tags);

  // Garante FileAttributes com UseNetwork = 1 para o Flash Player permitir rede local
  const attr_idx = swf.tags.findIndex((t) => t.code === TAG_FILE_ATTRIBUTES);
  if (attr_idx !== -1) {
    const data = Buffer.from(swf.tags[attr_idx].data);
    data[0] |= 0x01;
    swf.tags[attr_idx] = { ...swf.tags[attr_idx], data };
  } else {
    swf.tags.unshift({
      code: TAG_FILE_ATTRIBUTES,
      data: Buffer.from([0x01, 0x00, 0x00, 0x00]),
      long_header: false,
    });
  }

  return {
    buffer: serialize_swf(swf),
    old_host,
    old_port,
    host,
    port: port !== undefined ? port : old_port,
    ruffle_fixed,
  };
}

module.exports = { patch_swf, parse_swf, serialize_swf };
