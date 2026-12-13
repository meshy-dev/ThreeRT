// `THREE.Points` on the path tracer: a quad for each point, in the plane of the view, that the engine places every
// frame on the GPU (renderer/shaders/particles.wgsl). An object's points are one particle system of the engine: its
// rows of data are where the points are and what colour each is, which the engine takes in place, so a cloud whose
// points move, or of which more or fewer are drawn, is not a scene built again.
//
// A point has three.js's size: `size` in the renderer's logical pixels, or with `sizeAttenuation` under a perspective
// camera `size` times half the renderer's height over the depth, as three.js's WebGL renderer has it (a size of 1
// then spans the tangent of half the view's angle, at any distance). What a pixel spans in the world is the camera's
// projection's to say, not the engine's output's: the size is three.js's whatever resolution is traced.

import * as THREE from "three";
import type { AttachedMaterialShader } from "./addons.ts";
import { spriteQuad } from "./sprites.ts";
import type { CompiledParticleFunction, NodeMaterialFrame } from "./types.ts";

/** The engine's particle function that places the points of a `THREE.Points` as three.js sizes them. */
export const POINTS_FUNCTION = "three_points";

/**
 * The WGSL of a point's size in the world, as `spriteQuad` takes it (`size`, and `onScreen`: whether it grows with
 * the depth along the view). `pixels`: the size (vec2) in logical pixels; `screen`: half the renderer's size (vec2)
 * in them; `lens`: the camera's projection across and up, and 1 where it is a perspective (`pointLens`);
 * `attenuated`: a condition, the material's `sizeAttenuation`.
 *
 * Pixels over half the screen are what the point spans of the view's clip space, and over the projection what it
 * spans in the world, a unit of depth away (times the depth where the camera is a perspective). An attenuated size
 * is pixels times half the screen's height over the depth, so the depth is not in it; an orthographic camera
 * attenuates nothing.
 */
export function pointSize(v: { pixels: string; screen: string; lens: string; attenuated: string }): { size: string; onScreen: string } {
  return {
    size: `${v.pixels} * select(1.0, mix(1.0, ${v.screen}.y, ${v.lens}.z), ${v.attenuated}) / (${v.screen} * ${v.lens}.xy)`,
    onScreen: `!(${v.attenuated}) && ${v.lens}.z > 0.5`,
  };
}

/** The camera's projection across and up, and 1 where what it shows of a size shrinks with the depth (a perspective), 0 for an orthographic camera. */
export function pointLens(camera: THREE.Camera, to: THREE.Vector3): THREE.Vector3 {
  const e = camera.projectionMatrix.elements;
  return to.set(e[0]!, e[5]!, (camera as THREE.OrthographicCamera).isOrthographicCamera === true ? 0 : 1);
}

/**
 * The points three.js draws of a geometry. `capacity`: all it could (the entries of its index, else its vertices),
 * each a particle of the object's system; those from `first` up to `end` are drawn (its `drawRange`). `vertex(k)`:
 * the vertex the k-th is (through the index; undefined where it is the k-th itself). `version`: what changes when
 * which vertex a particle is does.
 */
export function pointsDrawn(geometry: THREE.BufferGeometry): { capacity: number; first: number; end: number; vertex: ((k: number) => number) | undefined; version: string } {
  const index = geometry.getIndex();
  const position = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
  const capacity = index ? index.count : (position?.count ?? 0);
  const range = geometry.drawRange;
  const first = Math.min(capacity, Math.max(0, Math.floor(range.start) || 0));
  const end = Number.isFinite(range.count) ? Math.min(capacity, first + Math.max(0, Math.floor(range.count))) : capacity;
  return { capacity, first, end, vertex: index ? (k) => index.getX(k) : undefined, version: `${geometry.id}:${index ? index.version : -1}` };
}

/** The body of the function (`o`: its `POut`): p[0] the size in pixels, `sizeAttenuation`, half the screen; p[1] the lens; p[2] the points drawn, from one up to another. */
const POINTS_CODE = (() => {
  const { size, onScreen } = pointSize({ pixels: "vec2<f32>(p[0].x)", screen: "p[0].zw", lens: "p[1]", attenuated: "p[0].y > 0.5" });
  return `    let q_number = f32(i.index);
    let q_at = (i.matrix * vec4<f32>(pdata(i, 0u).xyz, 1.0)).xyz;
${spriteQuad({ at: "q_at", turn: "0.0", size, onScreen, offset: "vec2<f32>(0.0)", extent: "vec2<f32>(1.0)", sizedAfter: true, visible: "q_number >= p[2].x && q_number < p[2].y && p[0].x > 0.0" })}    o.custom = vec4<f32>(1.0);
    // (Its colour, where the geometry has one for each point and the material shows them: the surface's to read.)
    if (i.rows > 1u) { o.custom = pdata(i, 1u); }
`;
})();

const screen = new THREE.Vector2();
const lens = new THREE.Vector3();

/**
 * The particle function of a `THREE.Points` whose material's nodes are not compiled (a `PointsMaterial`): a row of
 * data a point where it is, in the object's space, and with `colors` a second, its colour (linear, with its alpha
 * where the geometry's has one).
 */
function pointsFunction(colors: boolean): CompiledParticleFunction {
  const rows = colors ? 2 : 1;
  return {
    name: POINTS_FUNCTION,
    code: POINTS_CODE,
    helpers: "",
    params(frame: NodeMaterialFrame): number[] {
      const out = new Array<number>(32).fill(0);
      // (A material that is not a points material has no size to give: three.js draws its points a pixel wide.)
      const m = frame.material as (THREE.PointsMaterial & { isPointsNodeMaterial?: boolean }) | null;
      const sized = m?.isPointsMaterial === true || m?.isPointsNodeMaterial === true;
      const size = sized && typeof m.size === "number" ? m.size : 1;
      out[0] = Number.isFinite(size) ? size : 0;
      out[1] = sized && m.sizeAttenuation !== false ? 1 : 0;
      (frame.renderer as { getSize(v: THREE.Vector2): THREE.Vector2 }).getSize(screen);
      out[2] = screen.x * 0.5;
      out[3] = screen.y * 0.5;
      if (frame.camera) pointLens(frame.camera, lens);
      else lens.set(1, 1, 1);
      out[4] = lens.x;
      out[5] = lens.y;
      out[6] = lens.z;
      const drawn = pointsDrawn((frame.object as THREE.Points).geometry);
      out[8] = drawn.first;
      out[9] = drawn.end;
      return out;
    },
    rows,
    data(object, count, vertex) {
      const g = (object as THREE.Points).geometry;
      const out = new Float32Array(count * rows * 4);
      const position = g.getAttribute("position") as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
      const color = colors ? (g.getAttribute("color") as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined) : undefined;
      if (!position) return out;
      const alpha = color !== undefined && color.itemSize >= 4;
      for (let k = 0; k < count; k++) {
        const v = vertex ? vertex(k) : k;
        if (!(v >= 0 && v < position.count)) continue;
        const at = k * rows * 4;
        out[at] = position.getX(v);
        out[at + 1] = position.getY(v);
        out[at + 2] = position.getZ(v);
        if (rows === 1) continue;
        const has = color !== undefined && v < color.count;
        out[at + 4] = has ? color.getX(v) : 1;
        out[at + 5] = has ? color.getY(v) : 1;
        out[at + 6] = has ? color.getZ(v) : 1;
        out[at + 7] = has && alpha ? color.getW(v) : 1;
      }
      return out;
    },
    dataVersion(object) {
      const g = (object as THREE.Points).geometry;
      const of = (name: string) => {
        const a = g.getAttribute(name) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
        if (!a) return -1;
        return (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute === true ? (a as THREE.InterleavedBufferAttribute).data.version : (a as THREE.BufferAttribute).version;
      };
      return `${of("position")},${colors ? of("color") : ""}`;
    },
    own: true,
  };
}

/** The points function for a cloud without a colour of each point, and with. */
export const POINTS: readonly [CompiledParticleFunction, CompiledParticleFunction] = [pointsFunction(false), pointsFunction(true)];

/**
 * The material function of a points material with `vertexColors`: what the material shows times the point's own
 * colour, which the points function carries to the hit in the particle's custom floats (three.js multiplies the
 * colour by the vertex's, and the opacity by its alpha where it has one).
 */
export const POINT_COLORS: AttachedMaterialShader = {
  name: "three_point_colors",
  code: "    o.emissive = base.emissive * i.custom.rgb;\n    o.base = base.base * i.custom.rgb;\n    o.opacity = base.opacity * i.custom.a;",
  helpers: "",
  params: new Array<number>(32).fill(0),
  textures: new Array<THREE.Texture | null>(8).fill(null),
};
