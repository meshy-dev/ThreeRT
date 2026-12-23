// Makes the sample game's GLB files: node cli/live-edit/sample/rock-yard/make-assets.ts
// They are ordinary glTF, with the things an editor must not lose: extras, an extension nobody knows, names,
// a skin and an animation.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packGLB } from "../../../../packages/scene/src/encode.ts";

type V3 = [number, number, number];
interface Surface { position: number[]; normal: number[]; uv: number[]; index: number[] }
interface Part { name: string; surface: Surface; color: string; roughness: number; metalness?: number; emissive?: V3; at?: V3; extras?: object; bend?: (y: number) => { joints: number[]; weights: number[] } }

const linear = (hex: string) => [1, 3, 5].map(i => { const s = parseInt(hex.slice(i, i + 2), 16) / 255; return +(s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4).toFixed(5); });

function normals(position: number[], index: number[]) {
  // Vertices on one spot share their normal, also along the texture seam.
  const key = (i: number) => [0, 1, 2].map(k => Math.round(position[i * 3 + k] * 1e5)).join();
  const sum = new Map<string, V3>();
  for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = index.slice(t, t + 3).map(i => position.slice(i * 3, i * 3 + 3));
    const u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of index.slice(t, t + 3)) { const s = sum.get(key(i)) ?? [0, 0, 0]; sum.set(key(i), s.map((x, k) => x + n[k]) as V3); }
  }
  return Array.from({ length: position.length / 3 }, (_, i) => { const n = sum.get(key(i))!, l = Math.hypot(...n) || 1; return n.map(x => x / l); }).flat();
}

/** A shape turned on the y axis from [radius, height] pairs, bottom first. */
function turned(profile: [number, number][], sides: number): Surface {
  const position: number[] = [], uv: number[] = [], index: number[] = [], ring = sides + 1;
  for (const [j, [r, y]] of profile.entries()) for (let i = 0; i <= sides; i++) {
    const a = i % sides / sides * Math.PI * 2;
    position.push(r * Math.cos(a), y, -r * Math.sin(a));
    uv.push(i / sides, j / (profile.length - 1));
  }
  for (let j = 0; j + 1 < profile.length; j++) for (let i = 0; i < sides; i++) {
    const a = j * ring + i, b = a + 1, c = a + ring, d = c + 1;
    if (profile[j][0] > 0) index.push(a, b, d);
    if (profile[j + 1][0] > 0) index.push(a, d, c);
  }
  return { position, uv, index, normal: normals(position, index) };
}

/** A box with hard edges: 24 vertices, 12 triangles. */
function box([w, h, d]: V3, y: number): Surface {
  const position: number[] = [], normal: number[] = [], uv: number[] = [], index: number[] = [];
  for (const [n, u, v] of [[[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]], [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]], [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]]] as [V3, V3, V3][]) {
    const base = position.length / 3;
    for (const [s, t] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const p = n.map((x, k) => (x + u[k] * s + v[k] * t) / 2);
      position.push(p[0] * w, p[1] * h + y + h / 2, p[2] * d); normal.push(...n); uv.push((s + 1) / 2, (t + 1) / 2);
    }
    index.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { position, normal, uv, index };
}

function boulder(): Surface {
  // A subdivided icosahedron with lumps, sat on a flat bottom.
  const t = (1 + Math.sqrt(5)) / 2;
  let points: V3[] = ([[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]] as V3[])
    .map(p => p.map(v => v / Math.hypot(...p)) as V3);
  let faces = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8, 3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
  for (let round = 0; round < 3; round++) {
    const middle = new Map<string, number>(), next: number[] = [];
    const cut = (a: number, b: number) => {
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      if (!middle.has(k)) { const p = points[a].map((v, i) => v + points[b][i]) as V3, l = Math.hypot(...p); middle.set(k, points.push(p.map(v => v / l) as V3) - 1); }
      return middle.get(k)!;
    };
    for (let f = 0; f < faces.length; f += 3) {
      const [a, b, c] = faces.slice(f, f + 3), [x, y, z] = [cut(a, b), cut(b, c), cut(c, a)];
      next.push(a, x, z, b, y, x, c, z, y, x, y, z);
    }
    faces = next;
  }
  const lump = ([x, y, z]: V3) => 1 + 0.10 * Math.sin(3.1 * x + 1.3) * Math.sin(2.7 * z + 0.4) + 0.09 * Math.sin(4.3 * y + 2.1 * x + 0.7) + 0.05 * Math.sin(7.7 * z + 5.1 * x) * Math.cos(6.3 * y)
    + 0.035 * Math.sin(13 * x + 2) * Math.sin(12 * y + 1) * Math.sin(14 * z);
  points = points.map(p => { const k = lump(p); return [p[0] * 0.85 * k, Math.max(p[1] * 0.72 * k, -0.44), p[2] * 0.72 * k]; });
  const low = Math.min(...points.map(p => p[1]));
  const position = points.flatMap(([x, y, z]) => [x, y - low, z]);
  return { position, index: faces, normal: normals(position, faces), uv: points.flatMap(([x, y]) => [x, y]) };
}

function write(name: string, parts: Part[], extra: { skin?: { heights: number[] }; extras?: object } = {}) {
  const bytes: Uint8Array[] = [], bufferViews: object[] = [], accessors: object[] = [];
  let size = 0;
  const add = (array: Float32Array | Uint16Array | Uint8Array, type: string, componentType: number, more: object = {}, target?: number) => {
    const data = new Uint8Array(array.buffer);
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: data.length, ...(target ? { target } : {}) });
    const pad = -data.length & 3;
    bytes.push(data, new Uint8Array(pad));
    size += data.length + pad;
    const width = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type]!;
    return accessors.push({ bufferView: bufferViews.length - 1, componentType, count: array.length / width, type, ...more }) - 1;
  };
  const nodes: any[] = [], meshes: object[] = [], materials: object[] = [];
  for (const { name, surface, color, roughness, metalness = 0, emissive, at, extras, bend } of parts) {
    const { position, normal, uv, index } = surface, bounds = (f: typeof Math.min) => [0, 1, 2].map(k => Math.fround(f(...position.filter((_, i) => i % 3 === k))));
    const attributes: Record<string, number> = {
      POSITION: add(new Float32Array(position), "VEC3", 5126, { min: bounds(Math.min), max: bounds(Math.max) }, 34962),
      NORMAL: add(new Float32Array(normal), "VEC3", 5126, {}, 34962), TEXCOORD_0: add(new Float32Array(uv), "VEC2", 5126, {}, 34962),
    };
    if (bend) {
      const each = Array.from({ length: position.length / 3 }, (_, i) => bend(position[i * 3 + 1]));
      attributes.JOINTS_0 = add(new Uint8Array(each.flatMap(e => e.joints)), "VEC4", 5121, {}, 34962);
      attributes.WEIGHTS_0 = add(new Float32Array(each.flatMap(e => e.weights)), "VEC4", 5126, {}, 34962);
    }
    materials.push({ name: name + " paint", pbrMetallicRoughness: { baseColorFactor: [...linear(color), 1], roughnessFactor: roughness, metallicFactor: metalness }, ...(emissive ? { emissiveFactor: emissive } : {}) });
    meshes.push({ name, primitives: [{ attributes, indices: add(new Uint16Array(index), "SCALAR", 5123, {}, 34963), material: materials.length - 1 }], extras: { made: "by hand", part: name } });
    nodes.push({ name, mesh: meshes.length - 1, ...(at ? { translation: at } : {}), ...(extras ? { extras } : {}) });
  }
  const json: any = {
    asset: { version: "2.0", generator: "ThreeRT rock-yard sample", copyright: "CC0" }, scene: 0, scenes: [{ name, nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, accessors, bufferViews,
    extensionsUsed: ["EXAMPLE_unknown_tag"], extensions: { EXAMPLE_unknown_tag: { keep: [1, 2, 3] } }, extras: extra.extras ?? { price: 12, tags: ["yard"] },
  };
  if (extra.skin) {
    const { heights } = extra.skin, first = nodes.length;
    nodes[0].skin = 0;
    for (const [i, h] of heights.entries()) nodes.push({ name: "Bone " + i, translation: [0, i ? h - heights[i - 1] : h, 0], ...(i + 1 < heights.length ? { children: [first + i + 1] } : {}) });
    const inverse = heights.flatMap(h => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -h, 0, 1]);
    json.skins = [{ name: "Spine", joints: heights.map((_, i) => first + i), inverseBindMatrices: add(new Float32Array(inverse), "MAT4", 5126) }];
    json.scenes[0].nodes.push(first);
    const steps = 25, input = add(new Float32Array(steps).map((_, i) => i / (steps - 1) * 3), "SCALAR", 5126, { min: [0], max: [3] });
    const channels: object[] = [], samplers: object[] = [];
    for (let b = 1; b < heights.length; b++) {
      const rotation = new Float32Array(steps * 4);
      for (let i = 0; i < steps; i++) { const a = Math.sin(i / (steps - 1) * Math.PI * 2 - b * 0.5) * 0.13; rotation.set([0, 0, Math.sin(a), Math.cos(a)], i * 4); }
      samplers.push({ input, output: add(rotation, "VEC4", 5126), interpolation: "LINEAR" });
      channels.push({ sampler: b - 1, target: { node: first + b, path: "rotation" } });
    }
    json.animations = [{ name: "Sway", samplers, channels, extras: { loop: true } }];
  }
  const bin = new Uint8Array(size);
  let at = 0;
  for (const b of bytes) { bin.set(b, at); at += b.length; }
  json.buffers = [{ byteLength: size }];
  const file = packGLB(json, bin);
  writeFileSync(join(import.meta.dirname, "assets", name + ".glb"), file);
  console.log(name, file.length, "bytes,", parts.reduce((n, p) => n + p.surface.position.length / 3, 0), "vertices");
}

mkdirSync(join(import.meta.dirname, "assets"), { recursive: true });
write("rock", [{ name: "Rock", surface: boulder(), color: "#8d867b", roughness: 0.92, extras: { mass: 900 } }]);
write("crate", [
  { name: "Box", surface: box([0.9, 0.78, 0.9], 0), color: "#b98d5a", roughness: 0.85 },
  { name: "Lid", surface: box([0.96, 0.12, 0.96], 0), color: "#a87b48", roughness: 0.8, at: [0, 0.78, 0] },
]);
write("lantern", [
  { name: "Base", surface: turned([[0, 0], [0.34, 0], [0.34, 0.08], [0.24, 0.14], [0.16, 0.24], [0, 0.24]], 20), color: "#3c4146", roughness: 0.42, metalness: 0.85 },
  { name: "Post", surface: turned([[0, 0], [0.065, 0], [0.055, 0.4], [0.055, 0.8], [0.065, 1.2], [0, 1.2]], 14), color: "#3c4146", roughness: 0.42, metalness: 0.85, at: [0, 0.24, 0] },
  { name: "Lamp", surface: turned([[0, 0], [0.13, 0], [0.19, 0.12], [0.19, 0.34], [0.15, 0.42], [0, 0.42]], 18), color: "#f2e2a4", roughness: 0.3, emissive: [0.9, 0.7, 0.32], at: [0, 1.44, 0] },
  { name: "Cap", surface: turned([[0, 0], [0.27, 0], [0.2, 0.09], [0.07, 0.18], [0.03, 0.26], [0, 0.26]], 18), color: "#3c4146", roughness: 0.42, metalness: 0.85, at: [0, 1.86, 0] },
]);
write("mushroom", [
  { name: "Stem", surface: turned([[0, 0], [0.15, 0], [0.13, 0.12], [0.11, 0.3], [0.13, 0.5], [0, 0.5]], 18), color: "#e6dcc3", roughness: 0.8 },
  { name: "Cap", surface: turned([[0, 0], [0.38, 0], [0.4, 0.05], [0.37, 0.15], [0.29, 0.25], [0.17, 0.32], [0.07, 0.345], [0, 0.35]], 24), color: "#b3261e", roughness: 0.45, at: [0, 0.46, 0] },
]);
const heights = [0, 0.38, 0.72, 1.02];
const bend = (y: number) => {
  let i = 0;
  while (i < heights.length - 2 && y > heights[i + 1]) i++;
  const t = Math.min(1, Math.max(0, (y - heights[i]) / (heights[i + 1] - heights[i])));
  return { joints: [i, i + 1, 0, 0], weights: [1 - t, t, 0, 0] };
};
write("sprout", [{ name: "Sprout", color: "#4f8f3a", roughness: 0.7, bend,
  surface: turned([[0, 0], [0.09, 0], [0.07, 0.15], [0.055, 0.32], [0.05, 0.5], [0.05, 0.68], [0.06, 0.86], [0.1, 0.96], [0.19, 1.08], [0.22, 1.2], [0.18, 1.32], [0.08, 1.39], [0, 1.4]], 20) }],
{ skin: { heights } });
