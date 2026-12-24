'use strict';

const GEOMETRY_V1 = require('./geometry_v1.json');
const GEOMETRY_V2 = require('./geometry_v2.json');

const DEG_TO_RAD = Math.PI / 180;

/**
 * Quantização exata de pixels para Twips (1 px = 20 twips), espelhando
 * `Twips::from_pixels` do Ruffle (`swf/src/types/twips.rs`).
 */
function to_twips(px) {
  return Math.trunc(px * 20);
}

function quantize_twips(px) {
  return Math.trunc(px * 20) / 20;
}

/**
 * Transforma um retângulo local { xmin, xmax, ymin, ymax } para AABB em coordenadas
 * de palco, aplicando escala, rotação (graus, sentido horário como no Flash AVM1) e
 * translação (x, y), retornando bounds quantizados em Twips.
 */
function transform_rect_to_aabb(rect, { x = 0, y = 0, rotation = 0, scaleX = 1, scaleY = 1 } = {}) {
  const rad = rotation * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const corners = [
    [rect.xmin * scaleX, rect.ymin * scaleY],
    [rect.xmax * scaleX, rect.ymin * scaleY],
    [rect.xmin * scaleX, rect.ymax * scaleY],
    [rect.xmax * scaleX, rect.ymax * scaleY],
  ];

  let xmin = Infinity;
  let xmax = -Infinity;
  let ymin = Infinity;
  let ymax = -Infinity;

  for (const [lx, ly] of corners) {
    const gx = x + lx * cos - ly * sin;
    const gy = y + lx * sin + ly * cos;
    if (gx < xmin) xmin = gx;
    if (gx > xmax) xmax = gx;
    if (gy < ymin) ymin = gy;
    if (gy > ymax) ymax = gy;
  }

  return {
    xmin: Math.trunc(xmin * 20) / 20,
    xmax: Math.trunc(xmax * 20) / 20,
    ymin: Math.trunc(ymin * 20) / 20,
    ymax: Math.trunc(ymax * 20) / 20,
  };
}

/**
 * Interseção AABB compatível com MovieClip.hitTest(otherMc) do Flash AVM1.
 */
function aabb_intersects(a, b) {
  if (!a || !b) return false;
  return a.xmin <= b.xmax && a.xmax >= b.xmin && a.ymin <= b.ymax && a.ymax >= b.ymin;
}

/**
 * Retorna o AABB de palco de `_root["nave"+i].nave` (Sprite_487 dentro de Sprite_493).
 * No SWF, `nave` está posicionado em (-0.6, -5.75) dentro do container da nave,
 * que por sua vez gira por `_rotation` e translada por `(_x, _y)`.
 */
function get_ship_nave_aabb(ship, geom = GEOMETRY_V2) {
  const model_spec = geom.ship.models[String(ship.model)] || geom.ship.models['3'];
  const off = geom.ship.nave_offset;
  const b = model_spec.bounds;
  const cb = geom.ship.centro_bounds;
  // Em efetuaJogada(), `_rotation` é aplicado em `nave.nave` (Sprite_487),
  // cujo pivô está em (ship.x + off.tx, ship.y + off.ty).
  const local_rect = {
    xmin: Math.min(b.xmin, cb.xmin),
    xmax: Math.max(b.xmax, cb.xmax),
    ymin: Math.min(b.ymin, cb.ymin + model_spec.centro_ty),
    ymax: Math.max(b.ymax, cb.ymax + model_spec.centro_ty),
  };
  return transform_rect_to_aabb(local_rect, {
    x: ship.x + off.tx,
    y: ship.y + off.ty,
    rotation: ship.rotation,
  });
}

/**
 * Retorna o AABB de palco de `_root["nave"+i].nave.centro`.
 */
function get_ship_centro_aabb(ship, geom = GEOMETRY_V2) {
  const model_spec = geom.ship.models[String(ship.model)] || geom.ship.models['3'];
  const off = geom.ship.nave_offset;
  const cb = geom.ship.centro_bounds;
  const local_rect = {
    xmin: cb.xmin,
    xmax: cb.xmax,
    ymin: cb.ymin + model_spec.centro_ty,
    ymax: cb.ymax + model_spec.centro_ty,
  };
  return transform_rect_to_aabb(local_rect, {
    x: ship.x + off.tx,
    y: ship.y + off.ty,
    rotation: ship.rotation,
  });
}

/**
 * Retorna o AABB de palco de um projétil que move seu filho `bola` em local `+y`
 * (Torpedo `Sprite_496` e Granada `Sprite_507`).
 */
function get_projectile_aabb(proj, local_bounds) {
  const shifted = {
    xmin: local_bounds.xmin,
    xmax: local_bounds.xmax,
    ymin: local_bounds.ymin + proj.bola_y,
    ymax: local_bounds.ymax + proj.bola_y,
  };
  return transform_rect_to_aabb(shifted, {
    x: proj.x,
    y: proj.y,
    rotation: proj.rotation,
    scaleX: proj.scale,
    scaleY: proj.scale,
  });
}

/**
 * Retorna o AABB de palco de um dos 23 sub-clips `gambi1..23` do Laser (`Sprite_500`).
 */
function get_laser_gambi_aabb(laser, ty, geom = GEOMETRY_V2) {
  const gb = geom.laser.gambi_bounds;
  const shifted = {
    xmin: gb.xmin,
    xmax: gb.xmax,
    ymin: gb.ymin + ty,
    ymax: gb.ymax + ty,
  };
  return transform_rect_to_aabb(shifted, {
    x: laser.x,
    y: laser.y,
    rotation: laser.rotation,
  });
}

/**
 * Retorna o AABB de palco de `_root.bg_mc["ast"+k].hit_mc`.
 * Em `montaCenario()`, `ast._x = astx - bg_mc._x`, então no palco `ast` está em `(ast.x, ast.y)`.
 */
function get_asteroid_hit_aabb(ast, geom = GEOMETRY_V2) {
  const f = geom.asteroids.frames[String(ast.frame)] || geom.asteroids.frames['1'];
  const base = geom.asteroids.base_shape_bounds;
  return {
    xmin: ast.x + f.tx + base.xmin * f.scaleX,
    xmax: ast.x + f.tx + base.xmax * f.scaleX,
    ymin: ast.y + f.ty + base.ymin * f.scaleY,
    ymax: ast.y + f.ty + base.ymax * f.scaleY,
  };
}

/**
 * Retorna o AABB de palco de `_root.bg_mc.buraconegro_mc.hit_mc`.
 * Em `montaCenario()`, `buraconegro_mc._x = bnx - bg_mc._x`, então no palco está em `(bh.x, bh.y)`.
 */
function get_black_hole_hit_aabb(bh, geom = GEOMETRY_V2) {
  const b = geom.black_hole.hit_mc_bounds;
  return {
    xmin: bh.x + b.xmin,
    xmax: bh.x + b.xmax,
    ymin: bh.y + b.ymin,
    ymax: bh.y + b.ymax,
  };
}

/**
 * Retorna o AABB de palco da explosão de Autodestruição (`Sprite_503`, frame 6).
 */
function get_autodestruct_aabb(x, y, geom = GEOMETRY_V2) {
  const b = geom.autodestruct.bounds_f6;
  return {
    xmin: x + b.xmin,
    xmax: x + b.xmax,
    ymin: y + b.ymin,
    ymax: y + b.ymax,
  };
}

/**
 * Retorna o AABB de palco do pulso EMP (`Sprite_517`, frame 2).
 */
function get_emp_aabb(x, y, geom = GEOMETRY_V2) {
  const b = geom.emp.bounds_f2;
  return {
    xmin: x + b.xmin,
    xmax: x + b.xmax,
    ymin: y + b.ymin,
    ymax: y + b.ymax,
  };
}

module.exports = {
  GEOMETRY_V1,
  GEOMETRY_V2,
  to_twips,
  quantize_twips,
  transform_rect_to_aabb,
  aabb_intersects,
  get_ship_nave_aabb,
  get_ship_centro_aabb,
  get_projectile_aabb,
  get_laser_gambi_aabb,
  get_asteroid_hit_aabb,
  get_black_hole_hit_aabb,
  get_autodestruct_aabb,
  get_emp_aabb,
};
