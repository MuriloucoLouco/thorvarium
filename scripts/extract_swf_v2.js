#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parse_swf } = require('../src/shared/swf_patcher.js');

const TAG_SHOW_FRAME = 1;
const TAG_DEFINE_SHAPE = 2;
const TAG_DO_ACTION = 12;
const TAG_DEFINE_SHAPE2 = 22;
const TAG_PLACE_OBJECT2 = 26;
const TAG_DEFINE_SHAPE3 = 32;
const TAG_DEFINE_SPRITE = 39;
const TAG_EXPORT_ASSETS = 56;

class BitReader {
  constructor(buf, byteOffset = 0) {
    this.buf = buf;
    this.bytePos = byteOffset;
    this.bitPos = 0;
  }

  readUB(n) {
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      val = (val << 1) | ((this.buf[this.bytePos] >> (7 - this.bitPos)) & 1);
      this.bitPos += 1;
      if (this.bitPos === 8) {
        this.bitPos = 0;
        this.bytePos += 1;
      }
    }
    return val;
  }

  readSB(n) {
    if (n === 0) return 0;
    const u = this.readUB(n);
    const sign = 1 << (n - 1);
    return (u & sign) ? u - (1 << n) : u;
  }

  readFB(n) {
    return this.readSB(n) / 65536;
  }

  align() {
    if (this.bitPos > 0) {
      this.bitPos = 0;
      this.bytePos += 1;
    }
  }

  readRect() {
    const nbits = this.readUB(5);
    const xmin = this.readSB(nbits) / 20;
    const xmax = this.readSB(nbits) / 20;
    const ymin = this.readSB(nbits) / 20;
    const ymax = this.readSB(nbits) / 20;
    this.align();
    return { xmin, xmax, ymin, ymax, width: xmax - xmin, height: ymax - ymin };
  }

  readMatrix() {
    let scaleX = 1;
    let scaleY = 1;
    let rotateSkew0 = 0;
    let rotateSkew1 = 0;
    if (this.readUB(1)) {
      const nScaleBits = this.readUB(5);
      scaleX = this.readFB(nScaleBits);
      scaleY = this.readFB(nScaleBits);
    }
    if (this.readUB(1)) {
      const nRotateBits = this.readUB(5);
      rotateSkew0 = this.readFB(nRotateBits);
      rotateSkew1 = this.readFB(nRotateBits);
    }
    const nTranslateBits = this.readUB(5);
    const tx = this.readSB(nTranslateBits) / 20;
    const ty = this.readSB(nTranslateBits) / 20;
    this.align();
    return { scaleX, scaleY, rotateSkew0, rotateSkew1, tx, ty };
  }
}

function parse_subtags(buf, offset = 0) {
  const tags = [];
  let pos = offset;
  while (pos + 2 <= buf.length) {
    const h = buf.readUInt16LE(pos);
    pos += 2;
    const code = h >> 6;
    let len = h & 0x3f;
    if (len === 0x3f) {
      len = buf.readUInt32LE(pos);
      pos += 4;
    }
    tags.push({ code, data: buf.subarray(pos, pos + len) });
    pos += len;
    if (code === 0) break;
  }
  return tags;
}

function parse_define_shape(buf) {
  const id = buf.readUInt16LE(0);
  const br = new BitReader(buf, 2);
  const bounds = br.readRect();
  return { id, bounds };
}

function parse_place_object2(buf, swfVersion = 5) {
  const flags = buf[0];
  const depth = buf.readUInt16LE(1);
  const hasClipActions = (flags & 0x80) !== 0;
  const hasClipDepth = (flags & 0x40) !== 0;
  const hasName = (flags & 0x20) !== 0;
  const hasRatio = (flags & 0x10) !== 0;
  const hasColorTransform = (flags & 0x08) !== 0;
  const hasMatrix = (flags & 0x04) !== 0;
  const hasCharacter = (flags & 0x02) !== 0;
  const move = (flags & 0x01) !== 0;

  let pos = 3;
  let characterId = null;
  if (hasCharacter) {
    characterId = buf.readUInt16LE(pos);
    pos += 2;
  }
  let matrix = null;
  if (hasMatrix) {
    const br = new BitReader(buf, pos);
    matrix = br.readMatrix();
    pos = br.bytePos;
  }
  if (hasColorTransform) {
    const br = new BitReader(buf, pos);
    const hasAdd = br.readUB(1);
    const hasMult = br.readUB(1);
    const nbits = br.readUB(4);
    if (hasMult) {
      br.readSB(nbits); br.readSB(nbits); br.readSB(nbits); br.readSB(nbits);
    }
    if (hasAdd) {
      br.readSB(nbits); br.readSB(nbits); br.readSB(nbits); br.readSB(nbits);
    }
    br.align();
    pos = br.bytePos;
  }
  if (hasRatio) {
    pos += 2;
  }
  let name = null;
  if (hasName) {
    const nul = buf.indexOf(0, pos);
    if (nul !== -1) {
      name = buf.subarray(pos, nul).toString('latin1');
      pos = nul + 1;
    }
  }
  if (hasClipDepth) {
    pos += 2;
  }
  const clipActions = [];
  if (hasClipActions && pos + 4 <= buf.length) {
    const flagSize = swfVersion >= 6 ? 4 : 2;
    pos += 2; // reserved
    pos += flagSize; // allEventFlags
    while (pos + flagSize <= buf.length) {
      const eventFlags = flagSize === 4 ? buf.readUInt32LE(pos) : buf.readUInt16LE(pos);
      pos += flagSize;
      if (eventFlags === 0) break;
      const actionSize = buf.readUInt32LE(pos);
      pos += 4;
      let subPos = pos;
      let subLen = actionSize;
      if (flagSize === 4 && (eventFlags & 0x00020000) !== 0) { // ClipEventKeyPress (SWF6+)
        subPos += 1;
        subLen -= 1;
      }
      const actionBuf = buf.subarray(subPos, subPos + subLen);
      clipActions.push({ eventFlags, actions: disassemble_actions(actionBuf) });
      pos += actionSize;
    }
  }
  return { depth, move, characterId, matrix, name, hasClipActions, clipActions };
}

const OP_NAMES = {
  0x00: 'End',
  0x04: 'NextFrame',
  0x05: 'PreviousFrame',
  0x06: 'Play',
  0x07: 'Stop',
  0x0a: 'Add',
  0x0b: 'Subtract',
  0x0c: 'Multiply',
  0x0d: 'Divide',
  0x0e: 'Equals',
  0x0f: 'Less',
  0x10: 'And',
  0x11: 'Or',
  0x12: 'Not',
  0x13: 'StringEquals',
  0x14: 'StringLength',
  0x15: 'StringExtract',
  0x17: 'Pop',
  0x18: 'ToInteger',
  0x1c: 'GetVariable',
  0x1d: 'SetVariable',
  0x20: 'SetTarget2',
  0x21: 'StringAdd',
  0x22: 'GetProperty',
  0x23: 'SetProperty',
  0x24: 'CloneSprite',
  0x25: 'RemoveSprite',
  0x26: 'Trace',
  0x30: 'RandomNumber',
  0x34: 'GetTime',
  0x3a: 'Delete',
  0x3b: 'Delete2',
  0x3c: 'DefineLocal',
  0x3d: 'CallFunction',
  0x3e: 'Return',
  0x3f: 'Modulo',
  0x40: 'NewObject',
  0x41: 'DefineLocal2',
  0x42: 'InitArray',
  0x43: 'InitObject',
  0x44: 'TypeOf',
  0x47: 'Add2',
  0x48: 'Less2',
  0x49: 'Equals2',
  0x4a: 'ToNumber',
  0x4b: 'ToString',
  0x4c: 'PushDuplicate',
  0x4d: 'StackSwap',
  0x4e: 'GetMember',
  0x4f: 'SetMember',
  0x50: 'Increment',
  0x51: 'Decrement',
  0x52: 'CallMethod',
  0x53: 'NewMethod',
  0x66: 'StrictEquals',
  0x67: 'Greater',
  0x68: 'StringGreater',
  0x81: 'GotoFrame',
  0x87: 'StoreRegister',
  0x88: 'ConstantPool',
  0x8a: 'WaitForFrame',
  0x8b: 'SetTarget',
  0x8c: 'GoToLabel',
  0x96: 'Push',
  0x99: 'Jump',
  0x9b: 'DefineFunction',
  0x9d: 'If',
  0x9f: 'GotoFrame2',
};

function disassemble_actions(buf) {
  const lines = [];
  let pool = [];
  let pos = 0;

  while (pos < buf.length) {
    const start = pos;
    const op = buf[pos++];
    let len = 0;
    let payload = Buffer.alloc(0);
    if (op >= 0x80) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16LE(pos);
      pos += 2;
      payload = buf.subarray(pos, pos + len);
      pos += len;
    }

    const name = OP_NAMES[op] || `Op_0x${op.toString(16)}`;
    if (op === 0x88) {
      const count = payload.readUInt16LE(0);
      pool = [];
      let p = 2;
      for (let i = 0; i < count; i += 1) {
        const nul = payload.indexOf(0, p);
        if (nul === -1) break;
        pool.push(payload.subarray(p, nul).toString('latin1'));
        p = nul + 1;
      }
      lines.push(`@${start}: ConstantPool(${pool.length})`);
    } else if (op === 0x96) {
      const items = [];
      let p = 0;
      while (p < payload.length) {
        const type = payload[p++];
        if (type === 0) {
          const nul = payload.indexOf(0, p);
          const s = payload.subarray(p, nul).toString('latin1');
          items.push(JSON.stringify(s));
          p = nul + 1;
        } else if (type === 1) {
          items.push(`f32(${payload.readFloatLE(p)})`);
          p += 4;
        } else if (type === 2) {
          items.push('null');
        } else if (type === 3) {
          items.push('undefined');
        } else if (type === 4) {
          items.push(`reg(${payload[p++]})`);
        } else if (type === 5) {
          items.push(payload[p++] ? 'true' : 'false');
        } else if (type === 6) {
          // SWF Double has high 32-bit word first, then low 32-bit word
          const swapped = Buffer.allocUnsafe(8);
          payload.copy(swapped, 4, p, p + 4);
          payload.copy(swapped, 0, p + 4, p + 8);
          items.push(`${swapped.readDoubleLE(0)}`);
          p += 8;
        } else if (type === 7) {
          items.push(`${payload.readInt32LE(p)}`);
          p += 4;
        } else if (type === 8) {
          const idx = payload[p++];
          items.push(`c[${idx}]=${JSON.stringify(pool[idx])}`);
        } else if (type === 9) {
          const idx = payload.readUInt16LE(p);
          p += 2;
          items.push(`c[${idx}]=${JSON.stringify(pool[idx])}`);
        } else {
          items.push(`?type${type}`);
          break;
        }
      }
      lines.push(`@${start}: Push ${items.join(', ')}`);
    } else if (op === 0x99 || op === 0x9d) {
      const offset = payload.readInt16LE(0);
      lines.push(`@${start}: ${name} -> @${pos + offset} (${offset >= 0 ? '+' : ''}${offset})`);
    } else if (op === 0x81) {
      lines.push(`@${start}: GotoFrame ${payload.readUInt16LE(0) + 1}`);
    } else if (op === 0x8c) {
      const nul = payload.indexOf(0);
      lines.push(`@${start}: GoToLabel ${JSON.stringify(payload.subarray(0, nul === -1 ? payload.length : nul).toString('latin1'))}`);
    } else if (op === 0x87) {
      lines.push(`@${start}: StoreRegister reg(${payload[0]})`);
    } else if (op === 0x9b) {
      let p = 0;
      const nul = payload.indexOf(0, p);
      const fname = payload.subarray(p, nul).toString('latin1');
      p = nul + 1;
      const numParams = payload.readUInt16LE(p);
      p += 2;
      const params = [];
      for (let i = 0; i < numParams; i += 1) {
        const pn = payload.indexOf(0, p);
        params.push(payload.subarray(p, pn).toString('latin1'));
        p = pn + 1;
      }
      const codeSize = payload.readUInt16LE(p);
      lines.push(`@${start}: DefineFunction ${fname}(${params.join(', ')}) codeSize=${codeSize} end=@${pos + codeSize}`);
    } else if (op === 0x9f) {
      const flags = payload[0];
      lines.push(`@${start}: GotoFrame2 flags=0x${flags.toString(16)}`);
    } else {
      lines.push(`@${start}: ${name}`);
    }
    if (op === 0x00) break;
  }
  return { pool, lines };
}

function inspect_swf(swfPath) {
  const swf = parse_swf(fs.readFileSync(swfPath));
  const shapes = new Map();
  const sprites = new Map();
  const exportsMap = new Map();
  const rootFrames = [];

  let frameNum = 1;
  for (let idx = 0; idx < swf.tags.length; idx += 1) {
    const tag = swf.tags[idx];
    if (tag.code === TAG_SHOW_FRAME) {
      frameNum += 1;
    } else if (tag.code === TAG_DEFINE_SHAPE || tag.code === TAG_DEFINE_SHAPE2 || tag.code === TAG_DEFINE_SHAPE3) {
      const sh = parse_define_shape(tag.data);
      shapes.set(sh.id, sh);
    } else if (tag.code === TAG_EXPORT_ASSETS) {
      const count = tag.data.readUInt16LE(0);
      let p = 2;
      for (let i = 0; i < count; i += 1) {
        const id = tag.data.readUInt16LE(p);
        p += 2;
        const nul = tag.data.indexOf(0, p);
        const name = tag.data.subarray(p, nul).toString('latin1');
        p = nul + 1;
        exportsMap.set(id, name);
      }
    } else if (tag.code === TAG_DO_ACTION) {
      rootFrames.push({ tagIndex: idx, frame: frameNum, actions: disassemble_actions(tag.data) });
    } else if (tag.code === TAG_DEFINE_SPRITE) {
      const spriteId = tag.data.readUInt16LE(0);
      const frameCount = tag.data.readUInt16LE(2);
      const subtags = parse_subtags(tag.data, 4);
      const frames = [];
      const placements = [];
      let sf = 1;
      for (const st of subtags) {
        if (st.code === TAG_SHOW_FRAME) {
          sf += 1;
        } else if (st.code === TAG_DO_ACTION) {
          frames.push({ frame: sf, actions: disassemble_actions(st.data) });
        } else if (st.code === TAG_PLACE_OBJECT2) {
          placements.push({ frame: sf, ...parse_place_object2(st.data, swf.version) });
        }
      }
      sprites.set(spriteId, { spriteId, tagIndex: idx, frameCount, frames, placements });
    }
  }

  return { shapes, sprites, exportsMap, rootFrames };
}

if (require.main === module) {
  const swfPath = process.argv[2] || path.resolve(__dirname, '../swf/original/thorvarium2.swf');
  const cmd = process.argv[3] || 'summary';
  const arg = process.argv[4];
  const info = inspect_swf(swfPath);

  if (cmd === 'summary') {
    console.log(`SWF: ${swfPath}`);
    console.log(`Shapes: ${info.shapes.size}, Sprites: ${info.sprites.size}, Exports: ${info.exportsMap.size}`);
    console.log('--- Root DoAction frames ---');
    for (const rf of info.rootFrames) {
      console.log(`  tag#${rf.tagIndex} frame=${rf.frame} lines=${rf.actions.lines.length} pool=${rf.actions.pool.length}`);
    }
    console.log('--- Sprites with DoAction ---');
    for (const sp of info.sprites.values()) {
      if (sp.frames.length > 0) {
        const exp = info.exportsMap.get(sp.spriteId) || '';
        const totalLines = sp.frames.reduce((a, f) => a + f.actions.lines.length, 0);
        console.log(`  Sprite_${sp.spriteId} (tag#${sp.tagIndex}) frames=${sp.frameCount} actionFrames=${sp.frames.map((f) => f.frame).join(',')} lines=${totalLines} export=${exp}`);
      }
    }
    console.log('--- Exports ---');
    for (const [id, name] of info.exportsMap.entries()) {
      console.log(`  ${id} => ${name}`);
    }
  } else if (cmd === 'frame') {
    const fnum = Number.parseInt(arg, 10);
    for (const rf of info.rootFrames.filter((r) => r.frame === fnum)) {
      console.log(`=== Root frame ${rf.frame} (tag#${rf.tagIndex}) ===`);
      console.log(rf.actions.lines.join('\n'));
    }
  } else if (cmd === 'sprite') {
    const sid = Number.parseInt(arg, 10);
    const sp = info.sprites.get(sid);
    if (!sp) {
      console.error(`Sprite ${sid} not found`);
      process.exit(1);
    }
    console.log(`=== Sprite_${sp.spriteId} (tag#${sp.tagIndex}, frames=${sp.frameCount}, export=${info.exportsMap.get(sid) || ''}) ===`);
    for (const pl of sp.placements) {
      if (pl.characterId || pl.name || (pl.clipActions && pl.clipActions.length > 0)) {
        console.log(`  Place f=${pl.frame} depth=${pl.depth} char=${pl.characterId} name=${pl.name} matrix=${JSON.stringify(pl.matrix)} clipActions=${pl.clipActions ? pl.clipActions.length : 0}`);
        if (pl.clipActions) {
          for (const ca of pl.clipActions) {
            console.log(`    [ClipAction flags=0x${ca.eventFlags.toString(16)}]`);
            console.log(ca.actions.lines.map((l) => '      ' + l).join('\n'));
          }
        }
      }
    }
    for (const fr of sp.frames) {
      console.log(`--- Frame ${fr.frame} ---`);
      console.log(fr.actions.lines.join('\n'));
    }
  } else if (cmd === 'bounds') {
    const sid = Number.parseInt(arg, 10);
    const computeBounds = (charId, depth = 0) => {
      if (depth > 8) return null;
      if (info.shapes.has(charId)) {
        return { kind: 'shape', id: charId, bounds: info.shapes.get(charId).bounds };
      }
      if (info.sprites.has(charId)) {
        const sp = info.sprites.get(charId);
        const children = [];
        for (const pl of sp.placements) {
          if (pl.characterId) {
            children.push({
              frame: pl.frame,
              name: pl.name,
              matrix: pl.matrix,
              child: computeBounds(pl.characterId, depth + 1),
            });
          }
        }
        return { kind: 'sprite', id: charId, export: info.exportsMap.get(charId) || null, frames: sp.frameCount, children };
      }
      return { kind: 'other', id: charId };
    };
    console.log(JSON.stringify(computeBounds(sid), null, 2));
  }
}

module.exports = { inspect_swf, disassemble_actions };
