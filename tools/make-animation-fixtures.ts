// Writes tests/render/data/morph-blend.glb, the model the animation tests pose (renderer/src/skin.rs, tests/render,
// packages/scene): small enough to reason about by hand, with everything a blend of clips can touch.
//
//  - "strip": a skinned strip (joints "root" and "tip") with two morph targets, "bulge" (positions and normals) and
//    "widen" (positions alone);
//  - "blob": a quad without a skin, with one target, "lift", at weight 0.5 as the file has it (the node's weights);
//  - clips: "bend" (tip's rotation), "twist" (tip's rotation about another axis, root's translation, tip's scale in
//    steps), "swell" (strip's weights), "pulse" (blob's weight, a cubic spline).
//
//   node tools/make-animation-fixtures.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { packGLB } from "@threert/scene";
import { repoRoot } from "./lib/bench.ts";

const chunks: Uint8Array[] = [];
const views: object[] = [];
const accessors: object[] = [];
let at = 0;
function accessor(data: Float32Array | Uint16Array, type: "SCALAR" | "VEC2" | "VEC3" | "VEC4" | "MAT4", bounds = false): number {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const pad = (4 - (bytes.length % 4)) % 4;
  chunks.push(bytes, new Uint8Array(pad));
  views.push({ buffer: 0, byteOffset: at, byteLength: bytes.length });
  at += bytes.length + pad;
  const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
  const a: Record<string, unknown> = { bufferView: views.length - 1, componentType: data instanceof Float32Array ? 5126 : 5123, count: data.length / n, type };
  if (bounds) {
    const lo = Array(n).fill(Infinity), hi = Array(n).fill(-Infinity);
    data.forEach((v, i) => { lo[i % n] = Math.min(lo[i % n], v); hi[i % n] = Math.max(hi[i % n], v); });
    a.min = lo; a.max = hi;
  }
  accessors.push(a);
  return accessors.length - 1;
}
const f32 = (a: number[]) => new Float32Array(a);

// The strip: x in [-0.15, 0.15], y in [0, 1], 8 segments, facing +z; "tip" (at y = 0.5) holds its upper part.
const SEG = 8;
const sp: number[] = [], sn: number[] = [], suv: number[] = [], sj: number[] = [], sw: number[] = [], si: number[] = [];
const bulgeP: number[] = [], bulgeN: number[] = [], widenP: number[] = [];
for (let k = 0; k <= SEG; k++) {
  const y = k / SEG;
  for (const x of [-0.15, 0.15]) {
    sp.push(x, y, 0); sn.push(0, 0, 1); suv.push(x < 0 ? 0 : 1, 1 - y);
    const tip = Math.min(1, Math.max(0, (y - 0.25) / 0.5));
    sj.push(0, 1, 0, 0); sw.push(1 - tip, tip, 0, 0);
    bulgeP.push(0, 0, 0.3 * Math.sin(Math.PI * y)); bulgeN.push(0, -0.6 * Math.cos(Math.PI * y), 0);
    widenP.push(x, 0, 0);
  }
  if (k < SEG) si.push(k * 2, k * 2 + 1, k * 2 + 2, k * 2 + 1, k * 2 + 3, k * 2 + 2);
}
const strip = {
  attributes: { POSITION: accessor(f32(sp), "VEC3", true), NORMAL: accessor(f32(sn), "VEC3"), TEXCOORD_0: accessor(f32(suv), "VEC2"), JOINTS_0: accessor(new Uint16Array(sj), "VEC4"), WEIGHTS_0: accessor(f32(sw), "VEC4") },
  indices: accessor(new Uint16Array(si), "SCALAR"),
  material: 0,
  targets: [{ POSITION: accessor(f32(bulgeP), "VEC3", true), NORMAL: accessor(f32(bulgeN), "VEC3") }, { POSITION: accessor(f32(widenP), "VEC3", true) }],
};
// The blob: a quad 0.4 m a side facing +z; "lift" raises it 0.3 m and leans its top 0.2 m along x.
const blob = {
  attributes: { POSITION: accessor(f32([-0.2, 0, 0, 0.2, 0, 0, -0.2, 0.4, 0, 0.2, 0.4, 0]), "VEC3", true), NORMAL: accessor(f32([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), "VEC3"), TEXCOORD_0: accessor(f32([0, 1, 1, 1, 0, 0, 1, 0]), "VEC2") },
  indices: accessor(new Uint16Array([0, 1, 2, 1, 3, 2]), "SCALAR"),
  material: 1,
  targets: [{ POSITION: accessor(f32([0, 0.3, 0, 0, 0.3, 0, 0.2, 0.3, 0, 0.2, 0.3, 0]), "VEC3", true) }],
};
// Inverse bind matrices: root at the origin, tip at y = 0.5.
const ibm = accessor(f32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.5, 0, 1]), "MAT4");
const rotZ = (deg: number) => [0, 0, Math.sin((deg * Math.PI) / 360), Math.cos((deg * Math.PI) / 360)];
const rotY = (deg: number) => [0, Math.sin((deg * Math.PI) / 360), 0, Math.cos((deg * Math.PI) / 360)];
const time = (...t: number[]) => accessor(f32(t), "SCALAR", true);
const [STRIP, ROOT, TIP, BLOB] = [0, 1, 2, 3];
const clip = (name: string, tracks: { node: number; path: string; input: number; output: number; interpolation: string }[]) => ({
  name,
  samplers: tracks.map((t) => ({ input: t.input, output: t.output, interpolation: t.interpolation })),
  channels: tracks.map((t, k) => ({ sampler: k, target: { node: t.node, path: t.path } })),
});
const animations = [
  clip("bend", [{ node: TIP, path: "rotation", input: time(0, 0.5, 1), output: accessor(f32([...rotZ(0), ...rotZ(45), ...rotZ(90)]), "VEC4"), interpolation: "LINEAR" }]),
  clip("twist", [
    { node: TIP, path: "rotation", input: time(0, 1), output: accessor(f32([...rotY(0), ...rotY(120)]), "VEC4"), interpolation: "LINEAR" },
    { node: ROOT, path: "translation", input: time(0, 1), output: accessor(f32([0, 0, 0, 0.4, 0, 0]), "VEC3"), interpolation: "LINEAR" },
    { node: TIP, path: "scale", input: time(0, 0.5), output: accessor(f32([1, 1, 1, 1.5, 1, 1]), "VEC3"), interpolation: "STEP" },
  ]),
  clip("swell", [{ node: STRIP, path: "weights", input: time(0, 1), output: accessor(f32([0, 0, 1, 0.5]), "SCALAR"), interpolation: "LINEAR" }]),
  // (A cubic spline's values: in tangent, value, out tangent a key.)
  clip("pulse", [{ node: BLOB, path: "weights", input: time(0, 1), output: accessor(f32([0, 0, 2, 0, 1, 0]), "SCALAR"), interpolation: "CUBICSPLINE" }]),
];
const json = {
  asset: { version: "2.0", generator: "threert tests" },
  scene: 0,
  scenes: [{ nodes: [STRIP, ROOT, BLOB] }],
  nodes: [
    { name: "strip", mesh: 0, skin: 0 },
    { name: "root", children: [TIP] },
    { name: "tip", translation: [0, 0.5, 0] },
    { name: "blob", mesh: 1, translation: [0.8, 0.2, 0], weights: [0.5] },
  ],
  meshes: [
    { name: "strip", primitives: [strip], weights: [0, 0], extras: { targetNames: ["bulge", "widen"] } },
    { name: "blob", primitives: [blob], weights: [0], extras: { targetNames: ["lift"] } },
  ],
  skins: [{ joints: [ROOT, TIP], inverseBindMatrices: ibm }],
  materials: [
    { name: "strip", pbrMetallicRoughness: { baseColorFactor: [0.8, 0.25, 0.2, 1], metallicFactor: 0, roughnessFactor: 0.6 }, doubleSided: true },
    { name: "blob", pbrMetallicRoughness: { baseColorFactor: [0.2, 0.35, 0.8, 1], metallicFactor: 0, roughnessFactor: 0.6 }, doubleSided: true },
  ],
  animations,
  accessors,
  bufferViews: views,
  buffers: [{ byteLength: at }],
};
const bin = new Uint8Array(at);
let o = 0;
for (const c of chunks) { bin.set(c, o); o += c.length; }
const path = join(repoRoot, "tests/render/data/morph-blend.glb");
writeFileSync(path, packGLB(json, bin));
console.log(`${path}: ${accessors.length} accessors, ${at} bytes of data`);
