import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { RayChunks, type Traced } from "../src/hybrid-chunks.ts";
import type { RayScene } from "../src/three-compat.ts";

Object.assign(globalThis, { GPUBufferUsage: { VERTEX: 1, COPY_DST: 2, STORAGE: 4 } });

/** The native split, with chunks that follow the order of the meshes. */
function setup() {
  let corners: number[][] = [], origins: number[] = [], meshes = 0, limit = 0;
  const built: { key: number; world: number[] }[] = [];
  let retained = 0;
  const rays = {
    chunks: {
      add(p: Float32Array, index: Uint32Array | null) {
        const n = (index?.length ?? p.length / 3) / 3;
        for (let t = 0; t < n; t++) {
          corners.push([0, 1, 2].flatMap(k => { const v = index?.[3 * t + k] ?? 3 * t + k; return [...p.subarray(3 * v, 3 * v + 3)]; }));
          origins.push((meshes << 20 | t) >>> 0);
        }
        meshes++;
        return true;
      },
      sort(max: number) { limit = max; return Math.ceil(corners.length / max); },
      size: (i: number) => Math.min(limit, corners.length - i * limit),
      take(i: number, p: Float32Array, o: Uint32Array) {
        for (let k = 0; k < o.length; k++) { p.set(corners[i * limit + k]!, 9 * k); o[k] = origins[i * limit + k]!; }
        return true;
      },
      end() { corners = []; origins = []; meshes = 0; },
    },
    add(key: number, _b: unknown, _v: number, _p: number, _i: unknown, _n: number, _s: number, _e: number, _m: number, world: number[]) {
      built.push({ key, world: [...world] });
      return built.length;
    },
    retain() { retained++; },
  };
  const device = {
    createBuffer: ({ size }: { size: number }) => {
      const data = new ArrayBuffer(size);
      return { data, getMappedRange: () => data, unmap() {}, destroy() {} };
    },
  };
  const chunks = new RayChunks(device as unknown as GPUDevice, rays as unknown as RayScene);
  const frame = (entries: Traced[], count = 1) => {
    built.length = retained = 0;
    for (let i = 0; i < count; i++) {
      chunks.arrange(entries, e => e.mask);
      chunks.submit(() => {});
      chunks.built();
    }
    return built.length;
  };
  /** Every triangle that the chunks trace, as mesh number / triangle. */
  const traced = () => {
    const data = (chunks.table as unknown as { data: ArrayBuffer } | undefined)?.data;
    if (!data) return [];
    const table = new Uint32Array(data), chunksHere = table[0]! / 2, seen: string[] = [];
    for (let c = 0; c < chunksHere; c++) {
      const end = c + 1 < chunksHere ? table[2 * c + 2]! : table.length;
      for (let i = table[2 * c]!; i < end; i++) seen.push(table[2 * c + 1]! + (table[i]! >>> 20) + "/" + (table[i]! & 0xfffff));
    }
    return seen;
  };
  return { chunks, frame, traced, built };
}

function mesh(triangles: number, seed: number): Traced {
  const p = new Float32Array(triangles * 9).map((_, i) => seed + i);
  const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(p, 3));
  const o = new THREE.Mesh(geometry);
  o.updateMatrixWorld();
  return { o, geometry, mask: 2, solid: true, parts: [{}], owner: o };
}
const place = (e: Traced, x: number) => { e.o.position.x = x; e.o.updateMatrixWorld(); };
const count = (chunks: RayChunks, list: Traced[]) => list.filter(e => chunks.member(e.o) !== undefined).length;

test("one mesh that moves away leaves the others in their chunks", () => {
  const { chunks, frame, traced } = setup();
  const list = Array.from({ length: 8 }, (_, i) => mesh(1000, i * 1e4));
  assert.equal(frame(list), 1);
  assert.equal(count(chunks, list), 8);
  assert.equal(frame(list, 3), 0);
  place(list[3]!, 5);
  assert.equal(frame(list), 1);
  assert.equal(count(chunks, list), 7);
  assert.equal(chunks.member(list[3]!.o), undefined);
  const seen = traced();
  assert.equal(seen.length, 7000);
  assert.equal(new Set(seen).size, 7000);
  for (const e of list) if (e !== list[3]) assert.ok(seen.includes(chunks.member(e.o) + "/999"));
  // Hidden meshes leave as well, and the rest stays.
  frame(list.slice(1));
  assert.equal(count(chunks, list), 6);
});

test("a rebuilt chunk holds the triangles of the meshes that stayed", () => {
  const { chunks, frame } = setup();
  const list = [mesh(3000, 0), mesh(3000, 1e5), mesh(3000, 2e5)];
  const index = new THREE.BufferAttribute(new Uint32Array(9000).map((_, i) => 8999 - i), 1);
  list[2]!.geometry.setIndex(index);
  frame(list);
  place(list[0]!, 1);
  let positions: Float32Array | undefined;
  const device = (chunks as unknown as { device: { createBuffer(d: { size: number; label: string }): { data: ArrayBuffer } } }).device;
  const create = device.createBuffer;
  device.createBuffer = d => {
    const buffer = create(d);
    if (d.label === "ThreeRT ray chunk") positions = new Float32Array(buffer.data);
    return buffer;
  };
  frame(list);
  assert.equal(positions!.length, 2 * 3000 * 9);
  assert.deepEqual([...positions!.subarray(0, 3)], [1e5, 1e5 + 1, 1e5 + 2]);
  // The indexed mesh runs backwards.
  assert.deepEqual([...positions!.subarray(27000, 27003)], [2e5 + 26997, 2e5 + 26998, 2e5 + 26999]);
});

test("a car takes its chunks along", () => {
  const { chunks, frame, built } = setup();
  const list = Array.from({ length: 5 }, (_, i) => mesh(1000, i * 1e4));
  frame(list);
  const { key } = built[0]!;
  for (const e of list) place(e, 7);
  assert.equal(frame(list), 1);
  assert.equal(built[0]!.key, key);
  assert.equal(built[0]!.world[12], 7);
  assert.equal(count(chunks, list), 5);
});

test("meshes that settle again form chunks again, and one that keeps moving waits longer", () => {
  const { chunks, frame } = setup();
  const list = Array.from({ length: 6 }, (_, i) => mesh(1000, i * 1e4));
  frame(list);
  list.forEach((e, i) => place(e, i));
  frame(list);
  assert.ok(count(chunks, list) <= 1);
  for (const e of list) place(e, 0);
  frame(list, 256);
  assert.ok(count(chunks, list) >= 5, "never formed again");
  frame(list, 256);
  // A door that opens and shuts costs the others less and less.
  let rebuilds = 0;
  for (let i = 0; i < 12000; i++) {
    place(list[0]!, i % 400 < 10 ? 3 : 0);
    rebuilds += frame(list);
    assert.ok(count(chunks, list) >= 5, "the others lost their chunks");
  }
  assert.ok(rebuilds > 0 && rebuilds < 8, "rebuilt " + rebuilds);
});

test("any number of meshes can come and go", () => {
  const { chunks, frame } = setup();
  const triangles = 8;
  for (let round = 0; round < 8; round++) {
    const list = Array.from({ length: 1000 }, (_, i) => mesh(triangles, i));
    frame(list);
    assert.equal(count(chunks, list), 1000);
  }
  const many = Array.from({ length: 5000 }, (_, i) => mesh(triangles, i));
  frame(many);
  assert.equal(count(chunks, many), 5000);
  assert.equal(new Set(many.map(e => chunks.member(e.o))).size, 5000);
});
