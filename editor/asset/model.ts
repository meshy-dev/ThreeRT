// An asset as the editor sees it: named parts with their surface and their look, read from a GLB and written back.
//
// A part is one glTF primitive as one node places it. The operations (ops.ts) work on a Body: all parts in one frame whose
// y axis is up as the player sees the object.
//
// Every number that ends up in a mesh is made with + - * / and Math.sqrt only. Those give the same bits in every
// JavaScript engine, so the same steps build the same mesh everywhere.
import { GlbWriter, readAccessor, readFloats, readGLB, type Glb, type GltfMaterial, type GltfPrimitive } from "./glb.ts";

export type Vec3 = [number, number, number];
type Mat = ArrayLike<number>; // column-major 4 x 4, as in glTF and three.js

export interface Look {
  color: Vec3; alpha: number; roughness: number; metalness: number; emissive: Vec3; glow: number;
  textured: boolean; /** Shine and metal come from a texture. */ shineTextured?: boolean; /** A picture says which places glow. */ glowTextured?: boolean; /** Light does nothing to it. */ unlit?: boolean;
}
export interface Part {
  id: string; name: string; node: number; mesh: number; primitive: number; material: number;
  /** From the vertex data's own space to the asset's. */
  toAsset: number[];
  skinned: boolean;
  /** Bones move it. For each node with top bones of the skeleton: those, and what takes that node's space to the asset's. */
  bones?: { tops: number[]; frame: number[] }[];
  /** The nodes that the file's animation turns or moves it with: where each of them is, and where its new size wants it. */
  hinges?: [is: Vec3, to: Vec3][];
  /** How far the whole animated object has been scaled, in the asset's space. `toAsset` has it in it, and the vertices stay
   *  as they are: a file gets it above the skeleton, or the joints would stay behind. */
  stretch?: number[];
  /** Absent normals: flat faces. */
  position: Float32Array; normal?: Float32Array; tangent?: Float32Array;
  /** RGBA for each vertex, linear. Absent: white. */
  color?: Float32Array;
  /** Of a part with a picture, the share of its colour that is paint: RGB for each vertex, or once where `color` is absent,
   *  from 0 to the colour itself. It covers the hue of the picture and leaves its light and dark, so that the grain of the
   *  wood still shows. The rest of the colour tints the picture. Absent: all of it does. */
  paint?: Float32Array;
  /** Morph target deltas, and how much of each the file shows where no animation says otherwise. */
  targets: Record<string, Float32Array>[]; weights?: number[];
  index: Uint32Array;
  look: Look;
}
export interface Model { parts: Part[]; skipped: string[]; /** Lights, cameras and empty nodes, which a new size leaves where they are. */ loose?: string[] }

// ------------------------------------------------------------------------------------------------ matrices

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function multiply(a: Mat, b: Mat): number[] {
  const out = Array<number>(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return out;
}

/** How much a matrix enlarges a volume. Negative: it also mirrors. */
const volume = (m: Mat) => m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);

/** The inverse of an affine matrix. */
function invert(m: Mat): number[] {
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C;
  if (!det) throw new Error(det === 0 ? "A part is scaled to nothing, so it can't be edited" : "A part gets too large for a file");
  const k = 1 / det;
  const r = [A * k, B * k, C * k, 0, (c * h - b * i) * k, (a * i - c * g) * k, (b * g - a * h) * k, 0,
    (b * f - c * e) * k, (c * d - a * f) * k, (a * e - b * d) * k, 0];
  const [x, y, z] = [m[12], m[13], m[14]];
  return [...r, -(r[0] * x + r[4] * y + r[8] * z), -(r[1] * x + r[5] * y + r[9] * z), -(r[2] * x + r[6] * y + r[10] * z), 1];
}

/** A direction through a matrix. The matrix's own place does not count. */
export const turn = (m: Mat, [x, y, z]: Vec3): Vec3 =>
  [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z];
/** The normal of a surface that has gone through a matrix, by the inverse of that. */
const tilt = (back: Mat, [x, y, z]: Vec3) => normalize([0, 4, 8].map(k => back[k] * x + back[k + 1] * y + back[k + 2] * z));
const at = (a: ArrayLike<number>, v: number, size = 3): Vec3 => [a[v * size], a[v * size + 1], a[v * size + 2]];
/** A list of vectors, each of them changed. Any number after the third stays. */
function each(list: Float32Array, size: number, to: (v: Vec3, i: number) => Vec3): Float32Array {
  const out = list.slice();
  for (let v = 0; v < out.length / size; v++) out.set(to(at(list, v, size), v), v * size);
  return out;
}
function compose(n: { matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }): number[] {
  if (n.matrix) return n.matrix;
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1], [sx, sy, sz] = n.scale ?? [1, 1, 1], [tx, ty, tz] = n.translation ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + w * z) * sx, 2 * (x * z - w * y) * sx, 0,
    2 * (x * y - w * z) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + w * x) * sy, 0,
    2 * (x * z + w * y) * sz, 2 * (y * z - w * x) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

export function normalize(v: ArrayLike<number>): Vec3 {
  const l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** A direction as it lies on a surface with this normal. One along the normal lies nowhere on it, and any other does better. */
const along = (n: Vec3, v: Vec3) => { const to = cross(cross(n, v), n); return normalize(dot(to, to) > 1e-6 ? to : cross(n, Math.abs(n[0]) < 0.8 ? [1, 0, 0] : [0, 0, 1])); };

/** The rotation from asset space to a frame whose y axis is `up`. The identity when up is already +y. */
function uprightFrame(up: Vec3): number[] {
  const y = normalize(up);
  if (y[1] > 0.99999) return IDENTITY;
  // Keep x as close as possible to the asset's own x (or z when the object lies along it).
  const seed: Vec3 = Math.abs(y[0]) < 0.8 ? [1, 0, 0] : [0, 0, 1];
  const z = normalize(cross(seed, y)), x = cross(y, z);
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, 0, 0, 0, 1];
}

// ------------------------------------------------------------------------------------------------ colours

// Rounded, so that an engine's last bit in Math.pow can't make two hosts disagree.
export const toLinear = Array.from({ length: 256 }, (_, i) => {
  const s = i / 255;
  return Math.round((s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)) * 1e7) / 1e7;
});
export function hexToLinear(hex: string): Vec3 {
  const n = parseInt(hex.slice(1), 16);
  return [toLinear[n >> 16 & 255], toLinear[n >> 8 & 255], toLinear[n & 255]];
}
export function linearToHex(c: ArrayLike<number>): string {
  const byte = (v: number) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)));
  return "#" + [c[0], c[1], c[2]].map(v => byte(v).toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------------------------------------ GLB to model

const DRACO = "KHR_draco_mesh_compression";

function look(material?: GltfMaterial): Look {
  const p = material?.pbrMetallicRoughness ?? {};
  const [r, g, b, a] = p.baseColorFactor ?? [1, 1, 1, 1];
  return {
    color: [r, g, b], alpha: a, roughness: p.roughnessFactor ?? 1, metalness: p.metallicFactor ?? 1,
    emissive: (material?.emissiveFactor ?? [0, 0, 0]) as Vec3,
    glow: material?.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1,
    textured: !!p.baseColorTexture, ...(p.metallicRoughnessTexture ? { shineTextured: true } : {}), ...(material?.emissiveTexture ? { glowTextured: true } : {}), ...(material?.extensions?.KHR_materials_unlit ? { unlit: true } : {}),
  };
}

/** Reads a GLB's triangle meshes. What can't be edited is left out and named in `skipped`. */
export function loadModel(source: Uint8Array | Glb): Model {
  const glb = source instanceof Uint8Array ? readGLB(source) : source;
  const { json } = glb, nodes = json.nodes ?? [];
  const model: Model = { parts: [], skipped: [] };
  const world = new Map<number, number[]>();
  const place = (index: number, parent: number[]) => {
    if (world.has(index)) return;
    const m = multiply(parent, compose(nodes[index]));
    world.set(index, m);
    for (const child of nodes[index].children ?? []) place(child, m);
  };
  for (const s of json.scenes ?? []) for (const n of s.nodes ?? []) place(n, IDENTITY);
  const parent = new Map(nodes.flatMap((n, i) => (n.children ?? []).map(c => [c, i] as const))), joints = new Map<number, number>();
  for (const [i, s] of (json.skins ?? []).entries()) for (const j of s.joints) joints.set(j, i);
  // three.js shades a skinned mesh right only where its node is scaled along with its bones. One that a clip lets appear can have no size yet.
  for (const [i, n] of nodes.entries()) if (n.skin !== undefined && volume(world.get(i) ?? IDENTITY)) joints.set(i, n.skin);
  const above = (node: number) => { const out = [node]; for (let at = parent.get(node); at !== undefined && !out.includes(at); at = parent.get(at)) out.push(at); return out; };
  // Skins can share a skeleton and each name only some of its top bones. All that stand side by side grow together.
  const bonesOf = (skin: number, node: number): Part["bones"] => [...new Set([...json.skins![skin].joints, node].filter(j => joints.has(j)).map(j => {
    const top = above(j).findLast(n => joints.has(n))!;
    // A root can be in several scenes, with other neighbours in each.
    return nodes[parent.get(top) ?? -1]?.children ?? (json.scenes?.length === 1 ? json.scenes[0].nodes : undefined) ?? [top];
  }))].map(beside => ({ tops: beside.filter(n => joints.has(n)), frame: world.get(parent.get(beside[0]) ?? -1) ?? IDENTITY }));
  /** What takes a skinned mesh's vertices to the asset's space in the rest pose: its first joint. */
  const carried = (skin: number) => {
    const { joints: [first], inverseBindMatrices: back } = json.skins![skin], at = world.get(first) ?? IDENTITY;
    return first === undefined ? undefined : back === undefined ? at : multiply(at, readFloats(glb, back).array.subarray(0, 16));
  };
  // A second buffer is one that a decoder has to fill, also for a skeleton. Not every program lists that as required.
  const meshopt = (list?: string[]) => list?.some(e => /meshopt/.test(e)), packed = meshopt(json.extensionsRequired) || meshopt(json.extensionsUsed) && json.bufferViews?.some(v => v.buffer);
  model.loose = nodes.flatMap((n, i) => world.has(i) && n.mesh === undefined && !n.children?.length && !above(i).some(a => joints.has(a)) ? [n.name || "a node without a name"] : []);
  const moving = new Set((json.animations ?? []).flatMap(a => a.channels ?? []).filter(c => c.target?.path !== "weights").map(c => c.target?.node));
  // A second "Wheel" becomes "Wheel 2", unless another node has that name already.
  const nameOf = (node: (typeof nodes)[number]) => node.name || json.meshes![node.mesh!].name || "Part";
  const shown = nodes.filter((n, i) => n.mesh !== undefined && world.has(i)), taken = new Set(shown.map(nameOf)), used = new Set<string>();
  for (const [index, node] of nodes.entries()) {
    if (node.mesh === undefined || !world.has(index)) continue;
    const mesh = json.meshes![node.mesh], base = nameOf(node);
    let name = base;
    for (let n = 2; used.has(name) || (name !== base && taken.has(name)); n++) name = `${base} ${n}`;
    used.add(name);
    // A skinned mesh ignores its node.
    const skinned = node.skin !== undefined, toAsset = (skinned && !packed ? carried(node.skin!) : undefined) ?? world.get(index)!;
    const carrier = node.skin ?? joints.get(above(index).find(n => joints.has(n)) ?? -1), bones = carrier === undefined ? undefined : bonesOf(carrier, index);
    const more = bones ? { bones } : skinned ? {} : { hinges: above(index).filter(n => moving.has(n)).map(n => at(world.get(n)!, 3, 4)).map((v): [Vec3, Vec3] => [v, v]) };
    for (const [primitive, p] of mesh.primitives.entries()) {
      const why = (p.mode ?? 4) !== 4 ? "is not made of triangles"
        : p.extensions?.[DRACO] ? "is Draco-compressed"
        : packed ? "is meshopt-compressed"
        : p.attributes.POSITION === undefined ? "has no positions"
        : json.accessors?.[p.indices ?? p.attributes.POSITION]?.count === 0 ? "has no triangles"
        : !volume(toAsset) ? "is scaled to nothing" : undefined;
      if (why) { model.skipped.push(`${name} ${why}`); continue; }
      // One mesh that can't be read must not keep the others from being edited.
      try { model.parts.push(readPart(glb, { name, node: index, mesh: node.mesh, primitive, toAsset, skinned, ...more })); } catch (e) { model.skipped.push(`${name} can't be read (${(e as Error).message})`); }
    }
  }
  return model;
}

function readPart(glb: Glb, at: Pick<Part, "name" | "node" | "mesh" | "primitive" | "toAsset" | "skinned" | "bones" | "hinges">): Part {
  const mesh = glb.json.meshes![at.mesh], p = mesh.primitives[at.primitive];
  const position = readFloats(glb, p.attributes.POSITION).array, count = position.length / 3;
  const index = p.indices === undefined ? Uint32Array.from({ length: count }, (_, i) => i)
    : Uint32Array.from(readAccessor(glb, p.indices).array);
  const part: Part = {
    ...at, id: `${at.node}/${at.primitive}`, material: p.material ?? -1, position, index, look: look(p.material === undefined ? undefined : glb.json.materials![p.material]),
    targets: (p.targets ?? []).map(t => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, readFloats(glb, v).array]))), weights: glb.json.nodes![at.node].weights ?? mesh.weights,
  }, { NORMAL, TANGENT, COLOR_0 } = p.attributes;
  if (NORMAL !== undefined) part.normal = readFloats(glb, NORMAL).array;
  if (TANGENT !== undefined) part.tangent = readFloats(glb, TANGENT).array;
  if (COLOR_0 !== undefined) { const { array, size } = readFloats(glb, COLOR_0); part.color = size === 4 ? array : widen(array); }
  return part;
}

function widen(rgb: Float32Array): Float32Array {
  const out = new Float32Array(rgb.length / 3 * 4).fill(1);
  for (let i = 0, k = 0; i < rgb.length; i += 3, k += 4) { out[k] = rgb[i]; out[k + 1] = rgb[i + 1]; out[k + 2] = rgb[i + 2]; }
  return out;
}

// ------------------------------------------------------------------------------------------------ model to GLB

const sameLook = (a: Look, b: Look) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** The scale of a whole animated object as matrices for right above its skeleton's top bones, from the inside out. One is
 *  enough unless the skeleton stands askew. A node can't be sheared, so then there is a turn below a plain scale (Hestenes,
 *  "Inversion of Matrices by Biorthogonalization and Related Results", 1958). */
function aboveBones(stretch: number[], frame: number[]): number[][] {
  let scale = multiply(multiply(invert(frame), stretch), frame), turned = IDENTITY;
  // Turns two of the axes at a time until they are at right angles.
  for (let n = 0; n < 30; n++) {
    const i = n % 3, j = (n + 1) % 3, a = at(scale, i, 4), b = at(scale, j, 4), ab = dot(a, b);
    if (Math.abs(ab) <= 1e-6 * Math.sqrt(dot(a, a) * dot(b, b))) continue;
    const h = (dot(b, b) - dot(a, a)) / (2 * ab), t = (h < 0 ? -1 : 1) / (Math.abs(h) + Math.sqrt(1 + h * h)), c = 1 / Math.sqrt(1 + t * t), m = IDENTITY.slice();
    m[i * 5] = m[j * 5] = c; m[j * 4 + i] = t * c; m[i * 4 + j] = -t * c;
    scale = multiply(scale, m); turned = multiply(invert(m), turned);
  }
  return turned === IDENTITY ? [scale] : [turned, scale];
}

/** The source file with the edited parts in place of the originals. Everything else stays as it was. A part's `paint` has no
 *  place in a file: colours.ts puts it into the colours. */
export function saveModel(source: Uint8Array, before: Model, after: Model): Uint8Array {
  const changed = after.parts.filter((p, i) => p !== before.parts[i]);
  if (!changed.length) return source;
  const glb = readGLB(source), w = new GlbWriter(glb), { json } = w;
  // A mesh or material that something unedited also uses must keep its old form.
  const meshUsers = new Map<number, number>(), newMesh = new Map<number, number>(), newMaterial = new Map<string, number>();
  for (const n of json.nodes ?? []) if (n.mesh !== undefined) meshUsers.set(n.mesh, (meshUsers.get(n.mesh) ?? 0) + 1);
  // Lines, strips and whatever else is no part have a look to keep too.
  const ids = new Set(after.parts.map(p => p.id));
  const elsewhere = new Set((glb.json.nodes ?? []).flatMap((n, i) => n.mesh === undefined ? [] : glb.json.meshes![n.mesh].primitives.filter((_, k) => !ids.has(`${i}/${k}`)).map(p => p.material)));
  const scaled = new Set<number>();
  for (const part of changed) {
    const was = before.parts.find(p => p.id === part.id)!;
    for (const { tops, frame } of part.stretch && part.bones || []) if (!scaled.has(tops[0])) {
      const first = json.nodes!.length;
      let over = tops;
      for (const matrix of aboveBones(part.stretch!, frame)) over = [json.nodes!.push({ name: "Scale", matrix, children: over }) - 1];
      for (const list of [...json.nodes!.slice(0, first).map(n => n.children), ...(json.scenes ?? []).map(n => n.nodes)]) {
        const at = list?.indexOf(tops[0]) ?? -1;
        if (at >= 0) list!.splice(0, list!.length, ...list!.flatMap((n, i) => i === at ? over : tops.includes(n) ? [] : [n]));
      }
      scaled.add(tops[0]);
    }
    let mesh = newMesh.get(part.node);
    if (mesh === undefined) {
      mesh = part.mesh;
      if (meshUsers.get(mesh)! > 1) {
        json.meshes!.push(structuredClone(glb.json.meshes![mesh]));
        mesh = json.meshes!.length - 1;
        json.nodes![part.node].mesh = mesh;
      }
      newMesh.set(part.node, mesh);
    }
    const target = json.meshes![mesh].primitives[part.primitive];
    writeSurface(w, target, part, was);
    if (!sameLook(part.look, was.look)) {
      const key = part.material + JSON.stringify(part.look);
      let material = newMaterial.get(key);
      if (material === undefined) {
        const own = part.material < 0 ? {} : structuredClone(glb.json.materials![part.material]);
        const others = elsewhere.has(part.material) || after.parts.some(p => p.material === part.material && !sameLook(p.look, part.look));
        writeLook(w, own, part.look, was.look);
        if (others || part.material < 0) material = (json.materials ??= []).push(own) - 1;
        else json.materials![material = part.material] = own;
        newMaterial.set(key, material);
      }
      target.material = material;
    }
  }
  return w.finish();
}

/** Writes what a part has other than `was`. */
function writeSurface(w: GlbWriter, { attributes, targets }: GltfPrimitive, part: Part, was: Part) {
  const add = (array: Float32Array, type: string, bounds = false) => w.add(array, type, { target: 34962, bounds });
  if (part.position !== was.position) attributes.POSITION = add(part.position, "VEC3", true);
  if (part.normal && part.normal !== was.normal) attributes.NORMAL = add(part.normal, "VEC3");
  if (part.tangent && part.tangent !== was.tangent) attributes.TANGENT = add(part.tangent, "VEC4");
  if (part.color && part.color !== was.color) attributes.COLOR_0 = add(part.color, "VEC4");
  for (const [i, { POSITION }] of part.targets.entries()) if (POSITION && POSITION !== was.targets[i].POSITION) targets![i].POSITION = add(POSITION, "VEC3", true);
}

function writeLook({ json }: GlbWriter, m: GltfMaterial, now: Look, was: Look) {
  const pbr = m.pbrMetallicRoughness ??= {};
  if (now.color.some((v, i) => v !== was.color[i])) pbr.baseColorFactor = [...now.color, now.alpha];
  if (now.roughness !== was.roughness) pbr.roughnessFactor = now.roughness;
  if (now.metalness !== was.metalness) pbr.metallicFactor = now.metalness;
  if (now.emissive.some((v, i) => v !== was.emissive[i])) m.emissiveFactor = now.emissive;
  if (now.glow !== was.glow) {
    const name = "KHR_materials_emissive_strength";
    m.extensions = { ...m.extensions, [name]: { ...m.extensions?.[name], emissiveStrength: now.glow } };
    if (!json.extensionsUsed?.includes(name)) (json.extensionsUsed ??= []).push(name);
  }
}

// ------------------------------------------------------------------------------------------------ the body

export interface Bounds { min: Vec3; max: Vec3 }

/** An object while it is edited. The operations give its parts new lists and never write in one, as it can be the source's. */
export class Body {
  readonly parts: Part[];
  /** From the asset's space to one whose y axis is up. */
  private frame = IDENTITY;

  readonly loose: string[];
  constructor({ parts, loose = [] }: Model) { this.parts = parts.map(p => ({ ...p })); this.loose = loose; }

  orient(up: Vec3) { this.frame = uprightFrame(up); }

  partsOf(name?: string) { return this.parts.filter(p => !name || p.name === name); }

  /** The box around some parts, in the upright frame. A file can keep the vertices of several parts in one list, so only
   *  those that a part's own faces use count. */
  bounds(parts = this.parts): Bounds {
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const { position, index, toAsset, targets, weights = [] } of parts) {
      const m = multiply(this.frame, toAsset), p = weights.reduce((list, w, i) => { const by = w && targets[i]?.POSITION; return by ? list.map((v, k) => v + w * by[k]) : list; }, position);
      for (const v of index) for (let k = 0; k < 3; k++) {
        const x = m[k] * p[v * 3] + m[4 + k] * p[v * 3 + 1] + m[8 + k] * p[v * 3 + 2] + m[12 + k];
        if (x < min[k]) min[k] = x;
        if (x > max[k]) max[k] = x;
      }
    }
    return { min, max };
  }

  /** Scales parts by k = [x, y, z] and moves them by `to`, in the upright frame. `whole`: all of the object, so that its
   *  skeleton can grow along. */
  scaled(parts: Part[], [x, y, z]: Vec3, to: Vec3, whole = false) {
    const m = multiply(multiply(invert(this.frame), [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, ...to, 1]), this.frame);
    for (const part of parts) {
      part.hinges = part.hinges?.map(([is, to]) => [is, turn(m, to).map((v, k) => v + m[12 + k]) as Vec3]);
      if (whole && part.bones) { part.stretch = multiply(m, part.stretch ?? IDENTITY); part.toAsset = multiply(m, part.toAsset); continue; }
      const own = multiply(multiply(invert(part.toAsset), m), part.toAsset), back = invert(own), through = (v: Vec3) => turn(own, v);
      part.position = each(part.position, 3, v => through(v).map((c, k) => c + own[12 + k]) as Vec3);
      part.targets = part.targets.map(t => t.POSITION ? { ...t, POSITION: each(t.POSITION, 3, through) } : t);
      if (x === y && y === z) continue;
      if (part.normal) part.normal = each(part.normal, 3, v => tilt(back, v));
      // At a right angle to the normal. Few files have it quite so, and an uneven scale makes much of what is missing.
      if (part.normal && part.tangent) part.tangent = each(part.tangent, 4, (v, i) => along(at(part.normal!, i), normalize(through(v))));
    }
  }

  /** The edited parts. A part that no step changed comes back as the same object. */
  finish({ parts, skipped }: Model): Model {
    const kept = (p: Part, was: Part) => (Object.keys(p) as (keyof Part)[]).every(k => p[k] === was[k] || k === "look" && sameLook(p.look, was.look));
    return { parts: this.parts.map((p, i) => kept(p, parts[i]) ? parts[i] : p), skipped };
  }
}
