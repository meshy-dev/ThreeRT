// `THREE.Sprite` on the path tracer: the sprites of one material are one particle system of the engine, a quad each
// that the engine places every frame on the GPU, in the plane of the view (renderer/shaders/particles.wgsl).
//
// A system is a mesh and an acceleration structure of its own, built again each frame, so a system a sprite costs
// with their number and a system a material does not (a thousand sprites: about 8 ms a frame against none that can be
// told, on an Apple M4 at 720p). What differs from one sprite to the next is its rows of the system's data, which
// the engine takes in place: where it is, how large, how turned, where it is held.
//
// A sprite keeps its row for as long as it is drawn. A row that changed hands each time another sprite came or went
// would give a sprite that stands still the last position of another, and the frame a motion it did not have.

import type * as THREE from "three";
import type { PathEngine, SyncStats } from "./types.ts";

/** The engine's particle function that places a sprite as three.js does. */
export const SPRITE_FUNCTION = "three_sprite";

/** vec4s a sprite has in its system's data: (world position, rotation), (world scale x y, center x y). */
export const SPRITE_ROWS = 2;

/**
 * The WGSL that makes a sprite's quad of where it is and how it is held (`o`: the function's `POut`, `i` its `PIn`),
 * as three.js places a sprite: the quad is in the plane of the view (the camera's right and up), turned by `turn`
 * (rad) about the point it is held at. `at`: its place in the world. `size`: what a unit of it spans along its two
 * axes; `onScreen` (a condition): that size is one on screen, so it grows with the distance along the view
 * (`sizeAttenuation: false`). The quad is `extent` units, its middle `offset` units from the point it is held at (a
 * sprite: one unit, `0.5 - center`).
 *
 * `sizedAfter`: the size is along the view's right and up, applied after the turn, as three.js sizes a point (a
 * point wider than it is tall stays wide however it is turned); a sprite is sized along its own axes, then turned.
 * `visible` (a condition): whether the quad is drawn at all; it is without one.
 */
export function spriteQuad(v: { at: string; turn: string; size: string; onScreen: string; offset: string; extent: string; sizedAfter?: boolean; visible?: string }): string {
  const [x, y] = v.sizedAfter === true
    ? ["q_right * (q_size.x * q_cos) + i.up * (q_size.y * q_sin)", "i.up * (q_size.y * q_cos) - q_right * (q_size.x * q_sin)"]
    : ["(q_right * q_cos + i.up * q_sin) * q_size.x", "(i.up * q_cos - q_right * q_sin) * q_size.y"];
  return `    var q_size: vec2<f32> = ${v.size};
    if (${v.onScreen}) { q_size *= dot(${v.at} - i.cam, i.fwd); }
    let q_right = cross(i.fwd, i.up);
    let q_cos = cos(${v.turn});
    let q_sin = sin(${v.turn});
    let q_x = ${x};
    let q_y = ${y};
    let q_held = ${v.offset};
    let q_half = 0.5 * (${v.extent});
    o.center = ${v.at} + q_x * q_held.x + q_y * q_held.y;
    o.u = q_x * q_half.x;
    o.v = q_y * q_half.y;
    o.visible = ${v.visible ?? "true"};
`;
}

/**
 * A sprite placed by what it is (no node says where): its rows are (world position, the material's rotation) and
 * (world scale x y, center x y); p[0].x says its size is one on screen.
 */
export const SPRITE_WGSL = `fn pf_${SPRITE_FUNCTION}(i: PIn, p: array<vec4<f32>, 8>) -> POut {
    let a = pdata(i, 0u);
    let b = pdata(i, 1u);
    var o = POut(a.xyz, vec3<f32>(0.0), vec3<f32>(0.0), false, vec4<f32>(0.0));
    // (A row no sprite has, or a sprite of no size.)
    if (b.x == 0.0 || b.y == 0.0) { return o; }
${spriteQuad({ at: "a.xyz", turn: "a.w", size: "b.xy", onScreen: "p[0].x > 0.5", offset: "vec2<f32>(0.5) - b.zw", extent: "vec2<f32>(1.0)" })}    return o;
}
`;

/** Sprites a system has room for at first; it doubles when they are more (the scene is built again then). */
const FIRST_CAPACITY = 16;

interface Batch {
  /** The engine's particles object. */
  id: number;
  material: number;
  /** `sizeAttenuation` of the material (false: a size on screen). */
  attenuated: boolean;
  /** Sprites it has room for, and the room the engine's object was made with (0: not made yet). */
  capacity: number;
  built: number;
  /** `SPRITE_ROWS` vec4 a sprite: zeros where no sprite is. */
  data: Float32Array;
  /** Rows no sprite has. */
  free: number[];
  live: number;
  /** Rows changed since they were sent; whether the engine's object is shown. */
  dirty: boolean;
  shown: boolean;
}

interface Place {
  batch: Batch;
  row: number;
  epoch: number;
}

/** The sprites of a scene as the engine's particle systems: one for each material (and `sizeAttenuation`). */
export class SpriteBatches {
  private readonly engine: PathEngine;
  private readonly allocId: () => number;
  private readonly batches = new Map<string, Batch>();
  private readonly places = new Map<THREE.Sprite, Place>();
  private functionSent = false;

  constructor(engine: PathEngine, allocId: () => number) {
    this.engine = engine;
    this.allocId = allocId;
  }

  /** Sprites drawn by the last `commit`. */
  count = 0;

  /**
   * A sprite this frame draws (its `matrixWorld` current), with the engine's material of its three.js material.
   * `epoch`: the frame's, as `commit` is given it.
   */
  add(sprite: THREE.Sprite, material: number, epoch: number): void {
    const m = sprite.material as THREE.SpriteMaterial;
    const attenuated = m.sizeAttenuation !== false;
    const key = `${material}:${attenuated ? 1 : 0}`;
    let batch = this.batches.get(key);
    if (!batch) {
      batch = { id: this.allocId(), material, attenuated, capacity: 0, built: 0, data: new Float32Array(0), free: [], live: 0, dirty: false, shown: true };
      this.batches.set(key, batch);
    }
    let place = this.places.get(sprite);
    // (Another material, or its `sizeAttenuation` changed: the sprite is another system's.)
    if (place && place.batch !== batch) {
      this.release(place);
      place = undefined;
    }
    if (!place) {
      if (batch.free.length === 0) this.grow(batch);
      place = { batch, row: batch.free.pop()!, epoch };
      batch.live++;
      this.places.set(sprite, place);
    }
    place.epoch = epoch;
    const e = sprite.matrixWorld.elements;
    const rotation = typeof m.rotation === "number" ? m.rotation : 0;
    const at = place.row * SPRITE_ROWS * 4;
    const d = batch.data;
    const put = (k: number, v: number) => {
      const f = Math.fround(Number.isFinite(v) ? v : 0);
      if (d[at + k] !== f) {
        d[at + k] = f;
        batch.dirty = true;
      }
    };
    put(0, e[12]!);
    put(1, e[13]!);
    put(2, e[14]!);
    put(3, rotation);
    put(4, Math.hypot(e[0]!, e[1]!, e[2]!));
    put(5, Math.hypot(e[4]!, e[5]!, e[6]!));
    put(6, sprite.center.x);
    put(7, sprite.center.y);
  }

  /**
   * After the frame's sprites: the rows of those that are no longer drawn are given back, and what changed is sent
   * to the engine (a system made, or made again with more room; its rows in place; shown or hidden).
   */
  commit(epoch: number, stats: SyncStats): void {
    for (const [sprite, place] of this.places) {
      if (place.epoch === epoch) continue;
      this.release(place);
      this.places.delete(sprite);
    }
    let count = 0;
    for (const batch of this.batches.values()) {
      count += batch.live;
      if (batch.capacity === 0) continue;
      if (batch.built !== batch.capacity) {
        if (!this.functionSent) {
          this.engine.particleFunction(SPRITE_FUNCTION, SPRITE_WGSL, "");
          this.functionSent = true;
        }
        // (three.js draws no sprite into a shadow map: they cast none.)
        this.engine.object(batch.id, {
          name: `__sprites_${batch.id}`,
          parent: null,
          castShadow: false,
          kind: "particles",
          count: batch.capacity,
          emitter: { id: SPRITE_FUNCTION, params: [batch.attenuated ? 0 : 1] },
          material: batch.material,
        });
        if (batch.built === 0) stats.created++;
        else stats.updated++;
        // (An object made again keeps being shown or hidden as it was; its data is for the count it had.)
        batch.built = batch.capacity;
        batch.dirty = true;
      }
      if (batch.dirty) {
        this.engine.particleData(batch.id, SPRITE_ROWS, batch.data);
        batch.dirty = false;
        stats.updated++;
      }
      // (A system none of whose sprites is drawn runs nothing while it is hidden.)
      const shown = batch.live > 0;
      if (shown !== batch.shown) {
        this.engine.visible(batch.id, shown);
        batch.shown = shown;
        stats.updated++;
      }
    }
    this.count = count;
  }

  /** The engine's objects removed (another scene is bound, or the renderer is disposed). */
  clear(): void {
    for (const batch of this.batches.values()) {
      if (batch.built > 0) this.engine.remove(batch.id);
    }
    this.batches.clear();
    this.places.clear();
    this.count = 0;
  }

  private release(place: Place): void {
    const { batch, row } = place;
    batch.data.fill(0, row * SPRITE_ROWS * 4, (row + 1) * SPRITE_ROWS * 4);
    batch.free.push(row);
    batch.live--;
    batch.dirty = true;
  }

  private grow(batch: Batch): void {
    const capacity = batch.capacity === 0 ? FIRST_CAPACITY : batch.capacity * 2;
    const data = new Float32Array(capacity * SPRITE_ROWS * 4);
    data.set(batch.data);
    for (let row = capacity - 1; row >= batch.capacity; row--) batch.free.push(row);
    batch.capacity = capacity;
    batch.data = data;
  }
}
