// An asset as the editor sees it: named parts with their surface and their look, read from a GLB and written back.
//
// A part is one glTF primitive as one node places it. The operations (ops.ts) work on a Body: all parts in one
// frame whose y axis is up as the player sees the object, with vertices that share a position joined into one point,
// so a surface cannot tear along its texture or material seams.
//
// Every number that ends up in a mesh is made with + - * / and Math.sqrt only. Those give the same bits in every
// JavaScript engine, so the game and the CLI build the same mesh from the same steps.
import { GlbWriter, readAccessor, readFloats, readGLB, type Glb, type GltfMaterial, type Numbers } from "./glb.ts";
import { Given, pictureAt, putPicture, slots, type Pictures } from "./pictures.ts";

export type Vec3 = [number, number, number];
type Mat = ArrayLike<number>; // column-major 4 x 4, as in glTF and three.js

export interface Attribute {
  name: string; array: Float32Array; size: number; normalized?: boolean; integer?: "u8" | "u16";
  /** The game has put these numbers here in place of the file's: with one factor and one shift for each of the `size`
   *  numbers, or, if null, in some other way. */
  game?: { by: number[]; plus: number[] } | null;
}
/** A bone at rest. `carries`: from the vertices to the asset's space, by this bone. */
export interface Bone { name: string; world: number[]; carries: number[] }
export interface Look {
  color: Vec3; alpha: number; roughness: number; metalness: number; emissive: Vec3; glow: number;
  textured: boolean; /** Shine and metal come from a texture. */ shineTextured?: boolean; name: string;
  /** Pictures that are not the file's own any more. */
  pictures?: Pictures;
}
export interface Part {
  id: string; name: string; node: number; mesh: number; primitive: number; material: number;
  /** From the vertex data's own space to the asset's. */
  toAsset: number[];
  skinned: boolean;
  /** Bones move it: the nodes at the top of their skeleton, and the space those stand in, from there to the asset's. */
  bones?: { tops: number[]; frame: number[] };
  /** The bones that a skinned part's vertices go by, in the file's order, or the one that a rigid part hangs on. */
  hangs?: Bone[];
  /** The file's animation turns or moves its node. */
  hinged?: boolean;
  /** How far the whole animated object has been scaled, in the asset's space. The vertices here include it. A game or a
   *  file has to put it above the skeleton instead (`unstretched`), or the joints would stay behind. */
  stretch?: number[];
  position: Float32Array; normal: Float32Array; tangent?: Float32Array;
  /** RGBA, linear. Absent: white. */
  color?: Float32Array;
  /** The share of that colour which is paint: RGB, from 0 to the colour itself. It covers the hue of a picture and leaves
   *  its light and dark, so that the grain of the wood still shows. The rest of the colour tints the picture. Absent: all
   *  of it does. */
  paint?: Float32Array;
  rest: Attribute[];
  /** Morph target deltas. */
  targets: Record<string, Float32Array>[];
  index: Uint32Array;
  look: Look;
}
export interface Model { parts: Part[]; skipped: string[] }

// ------------------------------------------------------------------------------------------------ matrices

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function multiply(a: Mat, b: Mat): number[] {
  const out = Array<number>(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return out;
}

/** How much a matrix enlarges a volume. Negative: it also mirrors. */
export const volume = (m: Mat) => m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);

/** The inverse of an affine matrix. */
export function invert(m: Mat): number[] {
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C;
  if (!det) throw new Error("A part is scaled to nothing, so it can't be edited");
  const k = 1 / det;
  const r = [A * k, B * k, C * k, 0, (c * h - b * i) * k, (a * i - c * g) * k, (b * g - a * h) * k, 0,
    (b * f - c * e) * k, (c * d - a * f) * k, (a * e - b * d) * k, 0];
  const [x, y, z] = [m[12], m[13], m[14]];
  return [...r, -(r[0] * x + r[4] * y + r[8] * z), -(r[1] * x + r[5] * y + r[9] * z), -(r[2] * x + r[6] * y + r[10] * z), 1];
}

/** A direction through a matrix. The matrix's own place does not count. */
export const turn = (m: Mat, [x, y, z]: Vec3): Vec3 =>
  [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z];
/** A point through a matrix. */
export const move = (m: Mat, v: Vec3): Vec3 => turn(m, v).map((x, k) => x + m[12 + k]) as Vec3;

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
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** The rotation from asset space to a frame whose y axis is `up`. The identity when up is already +y. */
export function uprightFrame(up: Vec3): number[] {
  const y = normalize(up);
  if (y[1] > 0.99999) return IDENTITY;
  // Keep x as close as possible to the asset's own x (or z when the object lies along it).
  const seed: Vec3 = Math.abs(y[0]) < 0.8 ? [1, 0, 0] : [0, 0, 1];
  const z = normalize(cross(seed, y)), x = cross(y, z);
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, 0, 0, 0, 1];
}

// ------------------------------------------------------------------------------------------------ colours

// Rounded, so that an engine's last bit in Math.pow can't make two hosts disagree.
const toLinear = Array.from({ length: 256 }, (_, i) => {
  const s = i / 255;
  return Math.round((s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)) * 1e7) / 1e7;
});
export function hexToLinear(hex: string): Vec3 {
  const n = parseInt(hex.slice(1), 16);
  return [toLinear[n >> 16 & 255], toLinear[n >> 8 & 255], toLinear[n & 255]];
}
/** The same for a game that shows its numbers as they are, as many with an older three.js do: #804020 is 0.5, 0.25, 0.125. */
export const hexToPlain = (hex: string): Vec3 => [16, 8, 0].map(by => (parseInt(hex.slice(1), 16) >> by & 255) / 255) as Vec3;
/** How much of the colour of each vertex is paint, from 0 to 1. */
export const covering = (paint: Float32Array, color?: Float32Array, size = 4): Float32Array => Float32Array.from({ length: paint.length / 3 }, (_, v) => {
  let most = 0;
  for (let k = 0; k < 3; k++) { const all = color ? color[v * size + k] : 1; if (all > 0) most = Math.max(most, paint[v * 3 + k] / all); }
  return Math.min(1, most);
});
export function linearToHex(c: ArrayLike<number>): string {
  const byte = (v: number) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)));
  return "#" + [c[0], c[1], c[2]].map(v => byte(v).toString(16).padStart(2, "0")).join("");
}
export const plainToHex = (c: ArrayLike<number>): string => "#" + [c[0], c[1], c[2]].map(v => Math.round(255 * Math.min(1, Math.max(0, v))).toString(16).padStart(2, "0")).join("");

// ------------------------------------------------------------------------------------------------ GLB to model

const DRACO = "KHR_draco_mesh_compression";

function look(material: GltfMaterial | undefined, name: string): Look {
  const p = material?.pbrMetallicRoughness ?? {};
  const [r, g, b, a] = p.baseColorFactor ?? [1, 1, 1, 1];
  return {
    color: [r, g, b], alpha: a, roughness: p.roughnessFactor ?? 1, metalness: p.metallicFactor ?? 1,
    emissive: (material?.emissiveFactor ?? [0, 0, 0]) as Vec3,
    glow: material?.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1,
    textured: !!p.baseColorTexture, ...(p.metallicRoughnessTexture ? { shineTextured: true } : {}), name: material?.name ?? name,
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
  const above = (node: number) => { const out = [node]; for (let at = parent.get(node); at !== undefined && !out.includes(at); at = parent.get(at)) out.push(at); return out; };
  const bonesOf = (skin: number): Part["bones"] => {
    const tops = [...new Set(json.skins![skin].joints.map(j => above(j).findLast(n => joints.has(n))!))], [over] = tops.map(t => parent.get(t));
    if (tops.every(t => parent.get(t) === over)) return { tops, frame: over === undefined ? IDENTITY : world.get(over) ?? IDENTITY };
  };
  const called = (node: number) => nodes[node].name ?? `node ${node}`, skeletons = new Map<number, Bone[]>();
  const skeleton = (index: number): Bone[] => {
    const { joints, inverseBindMatrices: binds } = json.skins![index], back = binds === undefined ? undefined : readFloats(glb, binds).array;
    if (!skeletons.has(index)) skeletons.set(index, joints.map((j, i) => { const at = world.get(j) ?? IDENTITY; return { name: called(j), world: at, carries: back ? multiply(at, back.subarray(i * 16, i * 16 + 16)) : at }; }));
    return skeletons.get(index)!;
  };
  const moving = new Set((json.animations as { channels?: { target?: { node?: number } }[] }[] | undefined ?? []).flatMap(a => a.channels ?? []).map(c => c.target?.node));
  // A second "Wheel" becomes "Wheel 2", unless another node has that name already.
  const nameOf = (node: (typeof nodes)[number]) => node.name || json.meshes![node.mesh!].name || "Part";
  const shown = nodes.filter((n, i) => n.mesh !== undefined && world.has(i)), taken = new Set(shown.map(nameOf)), used = new Set<string>();
  for (const [index, node] of nodes.entries()) {
    if (node.mesh === undefined || !world.has(index)) continue;
    const mesh = json.meshes![node.mesh], base = nameOf(node);
    let name = base;
    for (let n = 2; used.has(name) || (name !== base && taken.has(name)); n++) name = `${base} ${n}`;
    used.add(name);
    // A skinned mesh ignores its node. In the rest pose a joint's matrix takes its vertices to the asset's space.
    const skin = node.skin === undefined ? undefined : skeleton(node.skin), toAsset = skin?.[0]?.carries ?? world.get(index)!;
    const bone = above(index).find(n => joints.has(n)), carrier = node.skin ?? joints.get(bone ?? -1), bones = carrier === undefined ? undefined : bonesOf(carrier);
    // What the file's animation moves without a skeleton hangs on the moved node in the same way.
    const hinge = bone ?? above(index).find(n => moving.has(n)), hangs = skin ?? (hinge === undefined ? undefined : [{ name: called(hinge), world: world.get(hinge)!, carries: toAsset }]);
    const more = { ...(bones ? { bones } : {}), ...(hangs ? { hangs } : {}), ...(!bones && !skin && above(index).some(n => moving.has(n)) ? { hinged: true } : {}) };
    for (const [primitive, p] of mesh.primitives.entries()) {
      const why = (p.mode ?? 4) !== 4 ? "is not made of triangles"
        : p.extensions?.[DRACO] ? "is Draco-compressed"
        : json.extensionsRequired?.some(e => /meshopt/.test(e)) ? "is meshopt-compressed"
        : p.attributes.POSITION === undefined ? "has no positions"
        : !volume(toAsset) ? "is scaled to nothing" : undefined;
      if (why) { model.skipped.push(`${name} ${why}`); continue; }
      // One mesh that can't be read must not keep the others from being edited.
      try { model.parts.push(readPart(glb, { name, node: index, mesh: node.mesh, primitive, toAsset, skinned: !!skin, ...more })); } catch (e) { model.skipped.push(`${name} can't be read (${(e as Error).message})`); }
    }
  }
  return model;
}

function readPart(glb: Glb, at: Pick<Part, "name" | "node" | "mesh" | "primitive" | "toAsset" | "skinned" | "bones" | "hangs" | "hinged">): Part {
  const p = glb.json.meshes![at.mesh].primitives[at.primitive];
  const position = readFloats(glb, p.attributes.POSITION).array, count = position.length / 3;
  const index = p.indices === undefined ? Uint32Array.from({ length: count }, (_, i) => i)
    : Uint32Array.from(readAccessor(glb, p.indices).array);
  const part: Part = {
    ...at, id: `${at.node}/${at.primitive}`, material: p.material ?? -1, position, normal: new Float32Array(0),
    rest: [], targets: [], index, look: look(p.material === undefined ? undefined : glb.json.materials![p.material], at.name),
  };
  for (const [name, accessor] of Object.entries(p.attributes)) {
    if (name === "POSITION") continue;
    const { array, size } = readFloats(glb, accessor);
    if (name === "NORMAL") part.normal = array;
    else if (name === "TANGENT") part.tangent = array;
    else if (name === "COLOR_0") part.color = size === 4 ? array : widen(array);
    else if (name === PAINT) part.paint = array;
    else {
      const raw = readAccessor(glb, accessor);
      part.rest.push({ name, array, size, normalized: raw.normalized,
        integer: raw.array instanceof Uint8Array ? "u8" : raw.array instanceof Uint16Array ? "u16" : undefined });
    }
  }
  for (const t of p.targets ?? []) {
    part.targets.push(Object.fromEntries(Object.entries(t).map(([k, v]) => [k, readFloats(glb, v).array])));
  }
  if (!part.normal.length) part.normal = faceNormals(position, index);
  return part;
}

function widen(rgb: Float32Array): Float32Array {
  const out = new Float32Array(rgb.length / 3 * 4).fill(1);
  for (let i = 0, k = 0; i < rgb.length; i += 3, k += 4) { out[k] = rgb[i]; out[k + 1] = rgb[i + 1]; out[k + 2] = rgb[i + 2]; }
  return out;
}

function faceNormals(p: Float32Array, index: Uint32Array): Float32Array {
  const n = new Float32Array(p.length);
  for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [index[t] * 3, index[t + 1] * 3, index[t + 2] * 3];
    const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const f = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) n[v + k] += f[k];
  }
  for (let i = 0; i < n.length; i += 3) n.set(normalize(n.subarray(i, i + 3)), i);
  return n;
}

// ------------------------------------------------------------------------------------------------ model to GLB

const sameLook = (a: Look, b: Look) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** The scale of a whole animated object as a matrix for right above its skeleton's top bones. */
export const aboveBones = (part: Part): number[] | undefined => part.stretch && part.bones && multiply(multiply(invert(part.bones.frame), part.stretch), part.bones.frame);

/** A part as it has to be under a skeleton that carries its `stretch`. `was` is the part before any edit: what only the
 *  scale has changed is then the same data as there. */
export function unstretched(part: Part, was: Part): Part {
  if (!part.stretch) return part;
  const m = multiply(multiply(invert(part.toAsset), invert(part.stretch)), part.toAsset), { position } = part, out = new Float32Array(position.length);
  let same = out.length === was.position.length;
  for (let i = 0; i < out.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = m[k] * position[i] + m[4 + k] * position[i + 1] + m[8 + k] * position[i + 2] + m[12 + k], old = was.position[i + k];
    out[i + k] = Math.abs(v - old) <= 2e-6 * (Math.abs(old) + 1e-2) ? old : v;
    same &&= out[i + k] === old;
  }
  // Skinning takes directions through the bones as they are. A rigid part on a bone gets proper normals.
  const direct = (list: Float32Array, size: number, unit = true, matrix = (k: number, j: number) => m[j * 4 + k]) => {
    const to = list.slice();
    for (let i = 0; i < to.length; i += size) {
      const v = [0, 1, 2].map(k => matrix(k, 0) * list[i] + matrix(k, 1) * list[i + 1] + matrix(k, 2) * list[i + 2]) as Vec3;
      to.set(unit ? normalize(v) : v, i);
    }
    return to;
  };
  const back = part.skinned ? undefined : invert(m), normals = back ? (k: number, j: number) => back[k * 4 + j] : undefined;
  return {
    ...part, position: same ? was.position : out,
    normal: same && part.index === was.index ? was.normal : direct(part.normal, 3, true, normals),
    ...(part.tangent ? { tangent: same && part.index === was.index ? was.tangent : direct(part.tangent, 4) } : {}),
    targets: part.targets.map((t, i) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, same ? was.targets[i][k] : direct(v, 3, false)]))),
  };
}

/** The source file with the edited parts in place of the originals. Everything else stays as it was. */
export function saveModel(source: Uint8Array, before: Model, after: Model, version?: Record<string, unknown>): Uint8Array {
  const glb = readGLB(source), w = new GlbWriter(glb), { json } = w;
  const changed = after.parts.filter((p, i) => p !== before.parts[i]);
  // A mesh or material that something unedited also uses must keep its old form.
  const meshUsers = new Map<number, number>(), newMesh = new Map<number, number>(), newMaterial = new Map<string, number>(), given = new Given();
  for (const n of json.nodes ?? []) if (n.mesh !== undefined) meshUsers.set(n.mesh, (meshUsers.get(n.mesh) ?? 0) + 1);
  // Lines, strips and whatever else is no part have a look to keep too.
  const ids = new Set(after.parts.map(p => p.id));
  const elsewhere = new Set((glb.json.nodes ?? []).flatMap((n, i) => n.mesh === undefined ? [] : glb.json.meshes![n.mesh].primitives.filter((_, k) => !ids.has(`${i}/${k}`)).map(p => p.material)));
  const scaled = new Set<number>();
  for (const edited of changed) {
    const was = before.parts.find(p => p.id === edited.id)!, part = unstretched(edited, was), matrix = aboveBones(edited);
    if (matrix && !scaled.has(part.bones!.tops[0])) {
      const { tops } = part.bones!, wrapper = json.nodes!.push({ name: "Scale", matrix, children: tops }) - 1;
      for (const list of [...json.nodes!.slice(0, wrapper).map(n => n.children), ...(json.scenes ?? []).map(n => n.nodes)]) {
        const at = list?.indexOf(tops[0]) ?? -1;
        if (at >= 0) list!.splice(0, list!.length, ...list!.flatMap((n, i) => i === at ? [wrapper] : tops.includes(n) ? [] : [n]));
      }
      for (const t of tops) scaled.add(t);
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
    if (!sameLook(part.look, was.look) || (part.color && !was.color && part.material < 0)) {
      const key = part.material + JSON.stringify(part.look);
      let material = newMaterial.get(key);
      if (material === undefined) {
        const own = part.material < 0 ? {} : structuredClone(glb.json.materials![part.material]);
        const others = elsewhere.has(part.material) || after.parts.some(p => p.material === part.material && !sameLook(p.look, part.look));
        writeLook(w, own, part.look, was.look, given);
        if (others || part.material < 0) material = (json.materials ??= []).push(own) - 1;
        else json.materials![material = part.material] = own;
        newMaterial.set(key, material);
      }
      target.material = material;
    }
  }
  const { extras } = json.asset as { extras?: unknown };
  if (version && (extras === undefined || extras && typeof extras === "object" && !Array.isArray(extras) && !Object.hasOwn(extras, "threertEdit"))) {
    Object.assign(json.asset, { extras: { ...extras, threertEdit: version } });
  }
  return w.finish();
}

/** The attribute with a part's `paint` in a file. glTF leaves names with an underscore to applications, so other programs
 *  show the tinted picture. */
const PAINT = "_PAINT";

/** Writes what a part has other than `was`. */
export function writeSurface(w: GlbWriter, target: { attributes: Record<string, number>; indices?: number; targets?: Record<string, number>[] }, part: Part, was: Partial<Part>) {
  const VERTEX = 34962, INDEX = 34963;
  if (part.position !== was.position) target.attributes.POSITION = w.add(part.position, "VEC3", { target: VERTEX, bounds: true });
  if (part.normal !== was.normal) target.attributes.NORMAL = w.add(part.normal, "VEC3", { target: VERTEX });
  if (part.tangent && part.tangent !== was.tangent) target.attributes.TANGENT = w.add(part.tangent, "VEC4", { target: VERTEX });
  if (part.color && part.color !== was.color) target.attributes.COLOR_0 = w.add(part.color, "VEC4", { target: VERTEX });
  if (part.paint && part.paint !== was.paint && part.look.textured) target.attributes[PAINT] = w.add(part.paint, "VEC3", { target: VERTEX });
  if (part.index !== was.index) {
    const small = part.position.length / 3 < 65535;
    target.indices = w.add(small ? Uint16Array.from(part.index) : part.index, "SCALAR", { target: INDEX });
  }
  const names = ["", "SCALAR", "VEC2", "VEC3", "VEC4"];
  for (const [i, a] of part.rest.entries()) {
    if (a.array === was.rest?.[i]?.array) continue;
    let data: Numbers = a.array;
    const max = a.integer === "u8" ? 255 : 65535;
    if (a.integer) {
      data = a.integer === "u8" ? new Uint8Array(a.array.length) : new Uint16Array(a.array.length);
      for (const [k, v] of a.array.entries()) data[k] = Math.round(a.normalized ? v * max : v);
    }
    // Vertex data is aligned to 4 bytes. Only joint indices, colours and weights come in these types, four at a time.
    if (a.integer === "u8" && a.size !== 4) data = a.array;
    target.attributes[a.name] = w.add(data, names[a.size], { target: VERTEX, normalized: a.normalized && data !== a.array });
  }
  for (const [i, t] of part.targets.entries()) {
    for (const [name, array] of Object.entries(t)) {
      if (array !== was.targets?.[i][name]) target.targets![i][name] = w.add(array, "VEC3", { target: VERTEX, bounds: name === "POSITION" });
    }
  }
}

function writeLook(w: GlbWriter, m: GltfMaterial, now: Look, was: Look, given: Given) {
  const { json } = w, pbr = m.pbrMetallicRoughness ??= {};
  for (const slot of slots) { const from = now.pictures?.[slot]; if (from !== undefined && from !== was.pictures?.[slot]) putPicture(w, m, slot, from === null ? undefined : pictureAt(from, slot), given); }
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

/** The point of a vertex that no face uses. Files can keep the vertices of several parts in one list. */
export const NO_POINT = 0xffffffff;
/** One part inside a Body. `point[v]` is the joined point that vertex v stands on. */
export interface Limb { part: Part; point: Uint32Array; moved: boolean; painted: boolean; /** Its node mirrors it, so its faces are wound the other way round. */ mirrored: boolean }
export interface Bounds { min: Vec3; max: Vec3 }
/** The colours of a part. No step looks at them to shape anything. */
export type Coat = Pick<Part, "look" | "color" | "paint">;
/** Something done to the colours of one limb. It knows them only from the coat it gets, so it does the same to a part
 *  of the same shape that has others. */
interface Stroke { limb: number; run(coat: Coat): void }

export class Body {
  limbs: Limb[] = [];
  /** The points' positions, 3 numbers each, in the upright frame. */
  p = new Float64Array(0);
  private n?: Float64Array;
  /** 1 for the points of a sheet with a front and a back in the same place, as leaves and cloth have. Such a point has
   *  the normal of one side. Known once the normals are, and absent when there is no such point. */
  sheet?: Uint8Array;
  /** From the asset's space to the one `p` is in. */
  private frame = IDENTITY;
  private strokes: Stroke[] = [];

  constructor(model: Model) {
    this.limbs = model.parts.map(part => ({ part: { ...part, look: { ...part.look } }, point: new Uint32Array(0), moved: false, painted: false, mirrored: volume(part.toAsset) < 0 }));
    this.join();
  }

  /** Turns the points so that y is up. The points stay as they are when it already is. */
  orient(up: Vec3) {
    const frame = uprightFrame(up);
    if (frame.every((v, i) => v === this.frame[i])) return;
    const m = multiply(frame, invert(this.frame)), { p } = this;
    for (let i = 0; i < p.length; i += 3) p.set(turn(m, [p[i], p[i + 1], p[i + 2]]), i);
    this.frame = frame;
    this.n = undefined;
  }

  /** A direction or a point given in the asset's space, in the current one. */
  local(v: Vec3): Vec3 { return turn(this.frame, v); }

  /** Where a limb's vertices are now, in the frame of `p`. */
  private places({ part: { toAsset, position: v }, point }: Limb): Float64Array {
    const m = this.frame === IDENTITY ? toAsset : multiply(this.frame, toAsset), out = new Float64Array(v.length), { p } = this;
    for (let i = 0; i < v.length; i += 3) for (let k = 0; k < 3; k++) {
      const at = point.length ? point[i / 3] : NO_POINT;
      out[i + k] = at === NO_POINT ? m[k] * v[i] + m[4 + k] * v[i + 1] + m[8 + k] * v[i + 2] + m[12 + k] : p[at * 3 + k];
    }
    return out;
  }

  /** Joins the vertices of all parts that share a position. */
  private join() {
    const places = this.limbs.map(l => this.places(l)), total = places.reduce((n, l) => n + l.length, 0);
    const all = new Float64Array(total), wide: number[] = [];
    let at = 0, size = 0;
    for (const [n, limb] of this.limbs.entries()) {
      const v = places[n], { index } = limb.part, first = at;
      limb.point = new Uint32Array(v.length / 3).fill(NO_POINT);
      for (let i = 0; i < index.length; i++) limb.point[index[i]] = 0;
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < v.length; i += 3, at += 3) {
        const unused = limb.point[i / 3] === NO_POINT;
        for (let k = 0; k < 3; k++) {
          const x = all[at + k] = v[i + k];
          if (unused) continue;
          if (x < min[k]) min[k] = x;
          if (x > max[k]) max[k] = x;
        }
      }
      if (at > first) for (let k = 0; k < 3; k++) size = Math.max(size, Math.abs(min[k]), Math.abs(max[k]));
      wide.push(Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]));
    }
    const tables = new Map<number, PointTable>(), points: number[] = [];
    at = 0;
    for (const [n, { point }] of this.limbs.entries()) {
      // A door knob in a landscape needs a finer sieve than the landscape. Steps of a thousand keep the parts next to
      // it, which are about as large, in the same one.
      let step = Math.max(size, 1e-9) * 2e-6;
      while (wide[n] > 0 && step > wide[n] * 1e-3) step /= 1000;
      let table = tables.get(step);
      if (!table) tables.set(step, table = new PointTable(total / 3));
      const first = at, spare: number[] = [], place = (i: number, next: number) => table.find(Math.round(all[i] / step), Math.round(all[i + 1] / step), Math.round(all[i + 2] / step), next);
      for (let i = 0; i < point.length; i++, at += 3) {
        if (point[i]) { spare.push(i); continue; }
        const found = point[i] = place(at, points.length / 3);
        if (found * 3 === points.length) points.push(all[at], all[at + 1], all[at + 2]);
      }
      if (!spare.length) continue;
      // An unused vertex goes along with a used one of its own part in the same place, so that boxes around it stay right.
      const own = new Set(point);
      for (const i of spare) { const found = place(first + i * 3, -1); if (found >= 0 && own.has(found)) point[i] = found; }
    }
    this.p = Float64Array.from(points);
    this.n = undefined;
  }

  get count() { return this.p.length / 3; }
  get triangles() { return this.limbs.reduce((n, l) => n + l.part.index.length / 3, 0); }

  /** Gives limbs points of their own in place of those they share with other limbs, which then don't bend along. The
   *  pieces of an animated body stay sewn together. The result joins them again, once they have their new form, where
   *  both are still in the same place: bumps and the like must not open a gap there. */
  release(limbs: Limb[]): () => void {
    const others = this.limbs.filter(l => !limbs.includes(l)), own = new Map<number, number>(), { p, count } = this;
    if (!others.length || limbs.some(l => l.part.skinned)) return () => {};
    const shared = new Uint8Array(count);
    for (const l of others) for (const i of l.point) shared[i] = 1;
    for (const l of limbs) if (l.point.some(i => shared[i] === 1)) l.point = l.point.map(i => {
      if (!shared[i]) return i;
      if (!own.has(i)) own.set(i, count + own.size);
      return own.get(i)!;
    });
    if (!own.size) return () => {};
    this.p = new Float64Array(p.length + own.size * 3);
    this.p.set(p);
    for (const [from, to] of own) this.p.set(p.subarray(from * 3, from * 3 + 3), to * 3);
    this.n = undefined;
    return () => {
      const back = new Map<number, number>(), still = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * (Math.abs(a) + 1e-3);
      for (const [from, to] of own) if ([0, 1, 2].every(k => still(this.p[from * 3 + k], this.p[to * 3 + k]))) back.set(to, from);
      if (back.size) for (const l of limbs) l.point = l.point.map(i => back.get(i) ?? i);
      this.n = undefined;
    };
  }

  /** Notes that whole parts were scaled by k = [x, y, z] around a point. The points have been moved already: this is
   *  for what else hangs on their size. `whole`: the whole object, so its skeleton can grow along. */
  scaled(limbs: Limb[], k: Vec3, around: Vec3, whole: boolean) {
    const [x, y, z] = k, [a, b, c] = around, back = invert(this.frame);
    const m = multiply(multiply(back, [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, a * (1 - x), b * (1 - y), c * (1 - z), 1]), this.frame);
    for (const { part } of limbs) {
      if (whole && part.bones) part.stretch = multiply(m, part.stretch ?? IDENTITY);
      const own = multiply(multiply(invert(part.toAsset), m), part.toAsset);
      part.targets = part.targets.map(t => !t.POSITION ? t : { ...t, POSITION: t.POSITION.map((_, i, all) => { const at = i - i % 3, r = i % 3; return own[r] * all[at] + own[4 + r] * all[at + 1] + own[8 + r] * all[at + 2]; }) });
    }
  }

  /** Puts other surfaces in the place of these limbs' own. What the new one does not have comes from the nearest place on
   *  the old one, such as a number that the game has given to every vertex. `repainted`: those with a new picture, which
   *  has nothing to do with the places that the game has chosen on the old one. */
  replace(news: Map<Limb, Part>, repainted = new Set<Limb>()) {
    const carried = new Map<Limb, () => ReturnType<typeof between>>(), close = this.closest();
    for (const [limb, shape] of news) {
      const { part } = limb, before = this.places(limb), old = { ...part }, m = part.stretch ? multiply(part.stretch, shape.toAsset) : shape.toAsset;
      const { position, normal, tangent, targets, index } = through({ ...shape, skinned: part.skinned }, multiply(invert(part.toAsset), m), m.every((v, i) => v === part.toAsset[i]));
      // The asset may have been exported again since, with or without normals in its shape keys.
      Object.assign(part, { position, normal, targets: part.targets.map((t, i) => Object.fromEntries(Object.keys(t).map(k => [k, targets[i]?.[k] ?? new Float32Array(position.length)]))), index });
      limb.point = new Uint32Array(position.length / 3).fill(NO_POINT);
      limb.moved = false;
      // The new surface comes from a file, with rounded numbers. Where it has a point of the old one, or of the part next
      // to it, that has to be the very same, or the seam between the two would come apart.
      const rounded = this.places(limb);
      for (let v = 0; v < limb.point.length; v++) limb.point[v] = close(rounded, v * 3);
      const now = this.places(limb);
      let near: ReturnType<typeof cameFrom> | undefined, spread: ReturnType<typeof between> | undefined;
      const came = () => near ??= cameFrom(before, old, now, { normal, index }), from = () => came().from;
      carried.set(limb, () => spread ??= between(before, old, came()));
      const more = shape.rest.filter(o => !part.rest.some(r => r.name === o.name));
      part.rest = part.rest.map(r => {
        const own = shape.rest.find(o => o.name === r.name && o.size === r.size), game = repainted.has(limb) && r.name.startsWith("TEXCOORD_") ? undefined : r.game;
        if (!own || game === null) return { ...r, array: orOld(r.array, pick(r.array, r.size, from())) };
        // The new surface has the file's place on the picture, and this copy may show another one.
        return { ...own, ...(game ? { game } : {}), array: orOld(r.array, game ? own.array.map((v, i) => v * game.by[i % r.size] + game.plus[i % r.size]) : own.array) };
      }).concat(more);
      if (part.tangent) part.tangent = tangent ?? tangents({ ...part, tangent: pick(part.tangent, 4, from()) });
    }
    this.join();
    for (const [limb, { color, paint }] of news) {
      const spread = carried.get(limb)!;
      this.paint(limb, coat => {
        coat.color = coat.color ? orOld(coat.color, color ?? spread()(coat.color, 4)) : color;
        coat.paint = paint ?? (coat.paint && spread()(coat.paint, 3));
      });
    }
  }

  /** Finds the point that is in a place but for the rounding of a file, or NO_POINT. */
  private closest(): (places: Float64Array, at: number) => number {
    const { p } = this;
    let size = 0;
    for (const v of p) size = Math.max(size, Math.abs(v));
    const step = Math.max(size, 1e-9) * 2e-6, table = new PointTable(p.length / 3), cell = (v: number) => Math.round(v / step);
    for (let i = 0; i < p.length; i += 3) table.find(cell(p[i]), cell(p[i + 1]), cell(p[i + 2]), i / 3);
    return (places, at) => {
      const [x, y, z] = [places[at], places[at + 1], places[at + 2]];
      // Two points this close can still be in two cells.
      for (let n = 0; n < 8; n++) {
        const side = (v: number, bit: number) => n & bit ? cell(v) + (v / step > cell(v) ? 1 : -1) : cell(v), i = table.find(side(x, 1), side(y, 2), side(z, 4), -1);
        if (i >= 0 && Math.abs(p[i * 3] - x) < step / 5 && Math.abs(p[i * 3 + 1] - y) < step / 5 && Math.abs(p[i * 3 + 2] - z) < step / 5) return i;
      }
      return NO_POINT;
    };
  }

  /** Changes a limb's colours, now and in every `recoat`. */
  paint(limb: Limb, run: Stroke["run"]) {
    run(limb.part);
    this.strokes.push({ limb: this.limbs.indexOf(limb), run });
  }

  /** Marks the limbs that own a point with some weight as reshaped. */
  touch(weight?: ArrayLike<number>) {
    this.n = undefined;
    for (const l of this.limbs) l.moved ||= !weight || l.point.some(i => weight[i] > 0);
  }

  /** Unit normals of the points: the faces around each, weighted by their angle there (Thürmer and Wüthrich,
   *  "Computing vertex normals from polygonal facets", 1998). */
  normals(): Float64Array {
    if (this.n) return this.n;
    const { p } = this, n = new Float64Array(p.length);
    this.corners((a, b, c) => addFaceNormal(p, n, a, b, c));
    this.sheet = undefined;
    const faint: number[] = [];
    for (let i = 0; i < n.length; i += 3) {
      const sum = Math.sqrt(n[i] * n[i] + n[i + 1] * n[i + 1] + n[i + 2] * n[i + 2]), l = sum || 1;
      if (sum < FAINT) faint.push(i / 3);
      n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
    }
    if (faint.length) this.sides(n, faint);
    return this.n = n;
  }

  /** Visits every face with the offsets of its corners in `p`, the way round that makes it face outwards. */
  private corners(visit: (a: number, b: number, c: number, part: Part) => void) {
    for (const { part, point, mirrored } of this.limbs) {
      const { index } = part;
      const [second, third] = mirrored ? [2, 1] : [1, 2];
      for (let t = 0; t < index.length; t += 3) visit(point[index[t]] * 3, point[index[t + second]] * 3, point[index[t + third]] * 3, part);
    }
  }

  /** Looks at the points whose faces cancel out. Where that is because every face has one of the same part that faces the
   *  other way, the rest of the sum is rounding, and the point gets the normal of the side whose face comes first. */
  private sides(n: Float64Array, faint: number[]) {
    const { p } = this, all = new Uint8Array(this.count), first = new Map<number, { to: Vec3; name: string }>(), side = new Float64Array(p.length), one = new Float64Array(9);
    for (const i of faint) all[i] = 1;
    // The faces around a point add up to its two sides; `back` counts how much of the angle is on the other one.
    const front = new Float64Array(this.count), back = new Float64Array(this.count);
    this.corners((a, b, c, { name }) => {
      if (!(all[a / 3] || all[b / 3] || all[c / 3])) return;
      one.fill(0);
      addFaceNormal(p, one, a, b, c, 0, 3, 6);
      for (const [k, at] of [a, b, c].entries()) if (all[at / 3]) {
        const v: Vec3 = [one[k * 3], one[k * 3 + 1], one[k * 3 + 2]], w = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
        if (!w) continue;
        if (!first.has(at)) first.set(at, { to: v, name });
        const { to, name: owner } = first.get(at)!;
        // A post on its base is no sheet: neither shows its side of the joint.
        if (owner !== name) front[at / 3] = NaN;
        if (v[0] * to[0] + v[1] * to[1] + v[2] * to[2] > 0) { front[at / 3] += w; for (let j = 0; j < 3; j++) side[at + j] += v[j]; } else back[at / 3] += w;
      }
    });
    for (const i of faint) {
      const v: Vec3 = [side[i * 3], side[i * 3 + 1], side[i * 3 + 2]], l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
      // On a needle's point the faces cancel out as well, but each half of them does for the most part too.
      if (!(Math.abs(front[i] - back[i]) <= FAINT * front[i] && l >= 0.7 * front[i] && l > 0)) continue;
      (this.sheet ??= new Uint8Array(this.count))[i] = 1;
      n.set(normalize(v), i * 3);
    }
  }

  /** The unit normal of each of a limb's vertices from its own faces only, so the two sides of a sheet have one each.
   *  Zero where a vertex belongs to both. */
  facing({ part: { position, index }, point, mirrored }: Limb): Float64Array {
    const out = new Float64Array(position.length), [second, third] = mirrored ? [2, 1] : [1, 2];
    for (let t = 0; t < index.length; t += 3) {
      const [a, b, c] = [index[t], index[t + second], index[t + third]];
      addFaceNormal(this.p, out, point[a] * 3, point[b] * 3, point[c] * 3, a * 3, b * 3, c * 3);
    }
    for (let i = 0; i < out.length; i += 3) {
      const l = Math.sqrt(out[i] * out[i] + out[i + 1] * out[i + 1] + out[i + 2] * out[i + 2]), k = l < FAINT ? 0 : 1 / l;
      for (let j = 0; j < 3; j++) out[i + j] *= k;
    }
    return out;
  }

  /** The parts (by id) that steps may see. Absent: all. For a game that shows only some of a file's objects. */
  within?: string[];
  limbsOf(name?: string) { return this.limbs.filter(l => (!name || l.part.name === name) && (!this.within || this.within.includes(l.part.id))); }

  /** 1 for the points of the named part (all parts without a name), 0 for the rest. */
  mask(name?: string): Float64Array {
    const out = new Float64Array(this.count);
    for (const l of this.limbsOf(name)) for (const i of l.point) out[i] = 1;
    return out;
  }

  bounds(mask?: ArrayLike<number>): Bounds {
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < this.count; i++) if (!mask || mask[i]) for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], this.p[i * 3 + k]); max[k] = Math.max(max[k], this.p[i * 3 + k]);
    }
    return { min, max };
  }

  /** Surface area around each point, a third of every face it belongs to. */
  areas(mask?: ArrayLike<number>): Float64Array {
    const out = new Float64Array(this.count), { p } = this;
    for (const { part, point } of this.limbs) for (let t = 0; t < part.index.length; t += 3) {
      const [a, b, c] = [point[part.index[t]], point[part.index[t + 1]], point[part.index[t + 2]]];
      if (mask && !(mask[a] && mask[b] && mask[c])) continue;
      const area = triangleArea(p, a * 3, b * 3, c * 3) / 3;
      out[a] += area; out[b] += area; out[c] += area;
    }
    return out;
  }

  /** The points each point is joined to by an edge, as offsets into one list. */
  neighbours(): { start: Uint32Array; list: Uint32Array } {
    const start = new Uint32Array(this.count + 1);
    const each = (visit: (a: number, b: number) => void) => {
      for (const { part: { index }, point } of this.limbs) for (let t = 0; t < index.length; t += 3) {
        const [a, b, c] = [point[index[t]], point[index[t + 1]], point[index[t + 2]]];
        if (a !== b) visit(a, b);
        if (b !== c) visit(b, c);
        if (c !== a) visit(c, a);
      }
    };
    each((a, b) => { start[a + 1]++; start[b + 1]++; });
    for (let i = 1; i < start.length; i++) start[i] += start[i - 1];
    const at = start.slice(), list = new Uint32Array(start[this.count]);
    each((a, b) => { list[at[a]++] = b; list[at[b]++] = a; });
    return { start, list };
  }

  /**
   * Splits edges longer than `longest` where the mask is set, until none is left or `most` triangles have come on top.
   * Every split is decided by an edge's two points alone, so the faces on both sides of a seam split alike
   * and no gap opens. (Conforming refinement by edge marking: Bank, Sherman and Weiser, "Refinement algorithms and
   * data structures for regular local mesh refinement", 1983.)
   */
  refine(longest: number, mask?: ArrayLike<number>, most = 60000, rounds = 8): boolean {
    const limit = longest * longest, end = this.triangles + most;
    let changed = false;
    for (let round = 0; round < rounds && this.triangles < end; round++) {
      const { p } = this, count = this.count;
      const split = new Map<number, number>();
      const key = (a: number, b: number) => a < b ? a * count + b : b * count + a;
      const long = (a: number, b: number) => {
        if (mask && !(mask[a] || mask[b])) return false;
        const [x, y, z] = [p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]];
        return x * x + y * y + z * z > limit;
      };
      const grown: number[] = [];
      const mark = (a: number, b: number) => {
        const k = key(a, b);
        if (split.has(k) || !long(a, b)) return;
        split.set(k, count + grown.length / 3);
        grown.push((p[a * 3] + p[b * 3]) / 2, (p[a * 3 + 1] + p[b * 3 + 1]) / 2, (p[a * 3 + 2] + p[b * 3 + 2]) / 2);
      };
      for (const { part: { index }, point } of this.limbs) for (let t = 0; t < index.length; t += 3) {
        const [a, b, c] = [point[index[t]], point[index[t + 1]], point[index[t + 2]]];
        mark(a, b); mark(b, c); mark(c, a);
      }
      if (!grown.length) break;
      changed = true;
      const wider = new Float64Array(p.length + grown.length);
      wider.set(p); wider.set(grown, p.length);
      if (mask) {
        const more = new Float64Array(wider.length / 3);
        more.set(mask);
        for (const [k, v] of split) more[v] = Math.max(mask[Math.floor(k / count)], mask[k % count]);
        mask = more;
      }
      this.p = wider;
      for (const limb of this.limbs) {
        const blend = splitLimb(limb, (a, b) => split.get(key(a, b)));
        if (blend) this.paint(limb, coat => {
          if (coat.color) coat.color = blend(coat.color, 4);
          if (coat.paint) coat.paint = blend(coat.paint, 3);
        });
      }
    }
    if (changed) this.n = undefined;
    return changed;
  }

  /** A copy that can be changed without changing this one. Vertex arrays are shared until something replaces them. */
  clone(): Body {
    const copy: Body = Object.create(Body.prototype);
    Object.assign(copy, this, {
      p: this.p.slice(),
      strokes: this.strokes.slice(),
      limbs: this.limbs.map(l => ({ ...l, part: { ...l.part, look: { ...l.part.look } } })),
    });
    return copy;
  }

  /** The edited parts. A part that no step touched comes back as the same object. */
  finish(source: Model): Model {
    const parts = this.limbs.map((limb, i) => {
      const was = source.parts[i], { part } = limb;
      const relooked = JSON.stringify(part.look) !== JSON.stringify(was.look);
      if (!limb.moved && !limb.painted && part.index === was.index && !relooked) return was;
      if (limb.moved) settle(this, limb, multiply(this.frame, was.toAsset));
      return part;
    });
    return { parts, skipped: source.skipped };
  }

  /** The way to the same edit of a model that differs from `source` in its colours only, without shaping it once more.
   *  `done`: the edited one. */
  recoat(source: Model, done: Model): (other: Model) => Model {
    const { strokes } = this, mine = this.limbs.map((l, i) => l.moved || l.painted || l.part.index !== source.parts[i].index);
    return other => {
      const coats: Coat[] = other.parts.map(({ look, color, paint }) => ({ look: { ...look }, color, paint }));
      for (const { limb, run } of strokes) run(coats[limb]);
      return { parts: other.parts.map((was, i) => mine[i] || !sameLook(coats[i].look, was.look) ? { ...done.parts[i], ...coats[i] } : was), skipped: other.skipped };
    };
  }
}

/** A sum of angles, in radians, that is little more than what angle() leaves over when all of them cancel out. */
const FAINT = 1e-3;

function triangleArea(p: Float64Array, a: number, b: number, c: number) {
  const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
  const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
  const [x, y, z] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  return Math.sqrt(x * x + y * y + z * z) / 2;
}

/** Adds the face a b c to the normals at its corners `na`, `nb`, `nc` (offsets; the points' own by default). */
function addFaceNormal(p: ArrayLike<number>, n: Float64Array | Float32Array, a: number, b: number, c: number, na = a, nb = b, nc = c) {
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
  const wx = p[c] - p[b], wy = p[c + 1] - p[b + 1], wz = p[c + 2] - p[b + 2];
  let x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
  const area = Math.sqrt(x * x + y * y + z * z);
  if (!(area > 0)) return;
  x /= area; y /= area; z /= area;
  const lu = Math.sqrt(ux * ux + uy * uy + uz * uz), lv = Math.sqrt(vx * vx + vy * vy + vz * vz), lw = Math.sqrt(wx * wx + wy * wy + wz * wz);
  const wa = angle((ux * vx + uy * vy + uz * vz) / (lu * lv));
  const wb = angle(-(ux * wx + uy * wy + uz * wz) / (lu * lw));
  const wc = angle((vx * wx + vy * wy + vz * wz) / (lv * lw));
  n[na] += x * wa; n[na + 1] += y * wa; n[na + 2] += z * wa;
  n[nb] += x * wb; n[nb + 1] += y * wb; n[nb + 2] += z * wb;
  n[nc] += x * wc; n[nc + 1] += y * wc; n[nc + 2] += z * wc;
}

// acos to 7e-5 rad with arithmetic only (Abramowitz and Stegun, "Handbook of Mathematical Functions", 4.4.45).
function angle(cos: number) {
  const x = Math.min(1, Math.abs(cos));
  const a = Math.sqrt(1 - x) * (1.5707288 + x * (-0.2121144 + x * (0.0742610 - 0.0187293 * x)));
  return cos < 0 ? 3.141592653589793 - a : a;
}

/** A part's surface through a matrix, or as it is. A skinned part's directions go through the bones as they are. */
export function through(part: Part, m: Mat, same = false): Pick<Part, "position" | "normal" | "tangent" | "targets" | "index"> {
  const { position, normal, tangent, targets, index } = part;
  if (same) return { position, normal, tangent, targets, index };
  const flip = volume(m) < 0, back = part.skinned ? undefined : invert(m), n = back ? [back[0], back[4], back[8], 0, back[1], back[5], back[9], 0, back[2], back[6], back[10]] : m;
  const each = (list: Float32Array, size: number, how: (v: Vec3) => Vec3) => {
    const out = list.slice();
    for (let i = 0; i < out.length; i += size) out.set(how([list[i], list[i + 1], list[i + 2]]), i);
    return out;
  };
  // How a shape key bends a normal goes with the normal, which is brought back to a length of 1.
  const bent = (d: Float32Array, own: Float32Array, size: number, by: Mat) => {
    const out = d.slice();
    for (let i = 0, k = 0; i < d.length; i += 3, k += size) {
      const [x, y, z] = turn(by, [own[k], own[k + 1], own[k + 2]]), l = Math.sqrt(x * x + y * y + z * z) || 1;
      out.set(turn(by, [d[i], d[i + 1], d[i + 2]]).map(v => v / l), i);
    }
    return out;
  };
  const turned = tangent && each(tangent, 4, v => normalize(turn(m, v)));
  if (flip && turned) for (let i = 3; i < turned.length; i += 4) turned[i] = -turned[i];
  return {
    position: each(position, 3, v => move(m, v)), normal: each(normal, 3, v => normalize(turn(n, v))), tangent: turned,
    targets: targets.map(t => Object.fromEntries(Object.entries(t).map(([k, d]) => [k, k === "NORMAL" ? bent(d, normal, 3, n) : k === "TANGENT" && tangent ? bent(d, tangent, 4, m) : each(d, 3, v => turn(m, v))]))),
    index: flip ? index.map((_, i) => index[i % 3 ? i - i % 3 + 3 - i % 3 : i]) : index,
  };
}

/** The entries of a list with these numbers. */
export function pick(list: Float32Array, size: number, from: Uint32Array): Float32Array {
  const out = new Float32Array(from.length * size);
  for (let i = 0; i < from.length; i++) for (let k = 0; k < size; k++) out[i * size + k] = list[from[i] * size + k];
  return out;
}

/** The old list itself when the new one has the same numbers but for rounding. The game may go on writing into it. */
const orOld = (old: Float32Array, now: Float32Array) => old.length === now.length && old.every((v, i) => Math.abs(v - now[i]) <= 1e-5 * Math.max(1, Math.abs(v))) ? old : now;

/** For each vertex, the direction to the middle of its triangles. It tells the two sides of a seam or colour border apart. */
function sides(p: ArrayLike<number>, index: Uint32Array): Float32Array {
  const out = new Float32Array(p.length);
  for (let i = 0; i < index.length; i++) for (let k = 0, t = i - i % 3; k < 3; k++) out[index[i] * 3 + k] += p[index[t] * 3 + k] + p[index[t + 1] * 3 + k] + p[index[t + 2] * 3 + k] - 3 * p[index[i] * 3 + k];
  for (let i = 0; i < out.length; i += 3) out.set(normalize([out[i], out[i + 1], out[i + 2]]), i);
  return out;
}

/** Which vertex of an old surface each vertex of the new one comes from: the nearest. When most of them have left their
 *  places, they are looked up with the surface brought back to its old box, in case it was moved or stretched as a whole.
 *  `stays`: 1 for one that is where that vertex was. `places`: where they were looked up. */
export function cameFrom(before: ArrayLike<number>, old: Pick<Part, "normal" | "index">, now: ArrayLike<number>, { normal, index }: Pick<Part, "normal" | "index">): { from: Uint32Array; stays: Uint8Array; places: ArrayLike<number> } {
  const box = (p: ArrayLike<number>, index: Uint32Array) => { const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]; for (const v of index) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[v * 3 + k]); max[k] = Math.max(max[k], p[v * 3 + k]); } return { min, wide: max.map((v, k) => v - min[k]) }; };
  const a = box(before, old.index), b = box(now, index), by = Math.max(...a.wide) * 1e-4, faces = sides(before, old.index), theirs = sides(now, index);
  const look = (places: ArrayLike<number>) => { const from = nearest(before, old, places, normal, faces, theirs), stays = Uint8Array.from(from, (o, v) => [0, 1, 2].every(k => Math.abs(before[o * 3 + k] - places[v * 3 + k]) <= by) ? 1 : 0); return { from, stays, places, many: stays.reduce((n, s) => n + s, 0) }; };
  const near = look(now);
  if (near.many * 2 >= near.from.length) return near;
  const back = Float64Array.from(now, (v, i) => a.min[i % 3] + (b.wide[i % 3] ? (v - b.min[i % 3]) / b.wide[i % 3] * a.wide[i % 3] : 0)), fitted = look(back);
  return fitted.many > near.many ? fitted : near;
}

/** What the colours of an old surface are on the new one, by what cameFrom() has found: those of the vertices that the new
 *  ones come from. Of several that come from one, those beside it on the old surface, as where faces were cut, have what is
 *  between the corners there. */
export function between(before: ArrayLike<number>, { index }: Pick<Part, "index">, { from, places }: ReturnType<typeof cameFrom>): (list: Float32Array, size: number) => Float32Array {
  const to = (a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number) => [a[i * 3] - b[j * 3], a[i * 3 + 1] - b[j * 3 + 1], a[i * 3 + 2] - b[j * 3 + 2]], dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const off = Float64Array.from(from, (o, v) => Math.hypot(...to(places, v, before, o))), least = new Float64Array(before.length / 3).fill(Infinity), around = new Map<number, number[]>();
  for (const [v, o] of from.entries()) least[o] = Math.min(least[o], off[v]);
  const more = Array.from(from.keys()).filter(v => off[v] > least[from[v]] * 1.0001), of = Uint32Array.from({ length: from.length * 3 }, (_, i) => from[i / 3 | 0]), share = Float32Array.from(of, (_, i) => i % 3 ? 0 : 1);
  for (const v of more) around.set(from[v], []);
  for (const [i, o] of index.entries()) around.get(o)?.push(i - i % 3);
  for (const v of more) {
    let best = off[v] / 2;
    for (const t of around.get(from[v])!) {
      const [a, b, c] = index.subarray(t, t + 3), x = to(before, b, before, a), y = to(before, c, before, a), z = to(places, v, before, a), xx = dot(x, x), xy = dot(x, y), yy = dot(y, y), zx = dot(z, x), zy = dot(z, y), wide = xx * yy - xy * xy;
      const p = (yy * zx - xy * zy) / wide, q = (xx * zy - xy * zx) / wide, side = to(before, c, before, b), [e, f, g] = [zx / xx, zy / yy, dot(to(places, v, before, b), side) / dot(side, side)].map(n => Math.min(1, Math.max(0, n)));
      // The nearest point is inside, or on one of the three sides.
      for (const [m, n] of p >= 0 && q >= 0 && p + q <= 1 ? [[p, q]] : [[e, 0], [0, f], [1 - g, g]]) {
        const far = Math.hypot(z[0] - m * x[0] - n * y[0], z[1] - m * x[1] - n * y[1], z[2] - m * x[2] - n * y[2]);
        if (far < best) { best = far; of.set([a, b, c], v * 3); share.set([1 - m - n, m, n], v * 3); }
      }
    }
  }
  return (list, size) => Float32Array.from({ length: from.length * size }, (_, i) => { const v = (i / size | 0) * 3, k = i % size; return list[of[v] * size + k] * share[v] + list[of[v + 1] * size + k] * share[v + 1] + list[of[v + 2] * size + k] * share[v + 2]; });
}

/** For each of some places, the vertex of a part that is nearest. Where several are in one place, as along a hard edge, the
 *  one that faces the same way, and then the one whose triangles lie on the same side (`own` and `theirs`, from sides()).
 *  `at`: where the part's vertices are. */
export function nearest(at: ArrayLike<number>, { index, normal }: Pick<Part, "normal" | "index">, places: ArrayLike<number>, normals: ArrayLike<number>, own?: Float32Array, theirs?: Float32Array): Uint32Array {
  // A k-d tree (Bentley, "Multidimensional Binary Search Trees Used for Associative Searching", 1975): `list` is cut in
  // half along its longest side, and so is each half. `boxes` has the box around the vertices of each, by its middle.
  const list = Uint32Array.from(new Set(index)), boxes = new Float64Array(list.length * 6), out = new Uint32Array(places.length / 3);
  const halve = (from: number, to: number) => {
    if (from >= to) return;
    const mid = from + to >> 1, min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++) for (let k = 0; k < 3; k++) { const v = at[list[i] * 3 + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
    boxes.set(min, mid * 6); boxes.set(max, mid * 6 + 3);
    const wide = max.map((v, k) => v - min[k]), k = wide.indexOf(Math.max(...wide)), key = (i: number) => at[list[i] * 3 + k];
    // Until the one in the middle is where it would be in order (Hoare, "Algorithm 65: find", 1961).
    for (let low = from, high = to - 1; low < high;) {
      const pivot = key(low + high >> 1);
      let i = low, j = high;
      while (i <= j) {
        while (key(i) < pivot) i++;
        while (key(j) > pivot) j--;
        if (i <= j) { const v = list[i]; list[i++] = list[j]; list[j--] = v; }
      }
      if (mid <= j) high = j; else if (mid >= i) low = i; else break;
    }
    halve(from, mid); halve(mid + 1, to);
  };
  halve(0, list.length);
  const whole = (list.length >> 1) * 6, size = list.length ? Math.max(...[0, 1, 2].map(k => boxes[whole + 3 + k] - boxes[whole + k])) : 0, turned = 1e-6 * size * size;
  let i = 0, best = Infinity;
  /** How far the box around some vertices is from the place. */
  const gap = (from: number, to: number) => {
    if (from >= to) return Infinity;
    const box = (from + to >> 1) * 6;
    let sum = 0;
    for (let k = 0; k < 3; k++) { const v = places[i + k], d = v < boxes[box + k] ? boxes[box + k] - v : v > boxes[box + 3 + k] ? v - boxes[box + 3 + k] : 0; sum += d * d; }
    return sum;
  };
  const look = (from: number, to: number) => {
    if (from >= to) return;
    const mid = from + to >> 1, v = list[mid], [x, y, z] = [at[v * 3] - places[i], at[v * 3 + 1] - places[i + 1], at[v * 3 + 2] - places[i + 2]];
    const unlike = (a: Float32Array, b: ArrayLike<number>) => 1 - a[v * 3] * b[i] - a[v * 3 + 1] * b[i + 1] - a[v * 3 + 2] * b[i + 2];
    const far = x * x + y * y + z * z + (unlike(normal, normals) + (own ? 0.1 * unlike(own, theirs!) : 0)) * turned;
    if (far < best || (far === best && v < out[i / 3])) { best = far; out[i / 3] = v; }
    const a = gap(from, mid), b = gap(mid + 1, to);
    if (a <= b && a <= best) look(from, mid);
    if (b <= best) look(mid + 1, to);
    if (a > b && a <= best) look(from, mid);
  };
  for (; i < places.length; i += 3) { best = Infinity; look(0, list.length); }
  return out;
}

/** Splits a limb's faces at the marked edges and blends every vertex attribute at the new vertices. Its colours are left
 *  to what it returns, if there are new ones. */
function splitLimb(limb: Limb, middle: (a: number, b: number) => number | undefined): ((array: Float32Array, size: number) => Float32Array) | undefined {
  const { part, point } = limb, { index } = part;
  const from: number[] = [], points: number[] = [], faces: number[] = [];
  const count = part.position.length / 3;
  const made = new Map<number, number>();
  const cut = (a: number, b: number) => {
    const m = middle(point[a], point[b]);
    if (m === undefined) return -1;
    const k = a < b ? a * count + b : b * count + a;
    let v = made.get(k);
    if (v === undefined) {
      made.set(k, v = count + points.length);
      from.push(Math.min(a, b), Math.max(a, b));
      points.push(m);
    }
    return v;
  };
  for (let t = 0; t < index.length; t += 3) {
    let [a, b, c] = [index[t], index[t + 1], index[t + 2]];
    let [ab, bc, ca] = [cut(a, b), cut(b, c), cut(c, a)];
    const cuts = Number(ab >= 0) + Number(bc >= 0) + Number(ca >= 0);
    if (cuts === 0) { faces.push(a, b, c); continue; }
    if (cuts === 3) { faces.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca); continue; }
    // Turn the face until the first edge is cut and, with two cuts, the last one is not.
    while (ab < 0 || (cuts === 2 && ca >= 0)) [a, b, c, ab, bc, ca] = [b, c, a, bc, ca, ab];
    if (cuts === 1) faces.push(a, ab, c, ab, b, c);
    else faces.push(ab, b, bc, a, ab, bc, a, bc, c);
  }
  if (!points.length) return;
  part.index = Uint32Array.from(faces);
  const blend = (array: Float32Array, size: number) => {
    const out = new Float32Array(array.length + from.length / 2 * size);
    out.set(array);
    for (let i = 0, at = array.length; i < from.length; i += 2) for (let k = 0; k < size; k++) {
      out[at++] = (array[from[i] * size + k] + array[from[i + 1] * size + k]) / 2;
    }
    return out;
  };
  const unit = (array: Float32Array, size: number) => {
    const out = blend(array, size);
    for (let i = array.length; i < out.length; i += size) out.set(normalize([out[i], out[i + 1], out[i + 2]]), i);
    return out;
  };
  part.position = blend(part.position, 3);
  part.normal = unit(part.normal, 3);
  if (part.tangent) {
    const { tangent } = part;
    part.tangent = unit(tangent, 4);
    for (let i = tangent.length + 3, k = 0; i < part.tangent.length; i += 4, k += 2) part.tangent[i] = tangent[from[k] * 4 + 3];
  }
  part.rest = blendRest(part.rest, from, blend);
  part.targets = part.targets.map(t => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, blend(v, 3)])));
  const joined = new Uint32Array(point.length + points.length);
  joined.set(point); joined.set(points, point.length);
  limb.point = joined;
  return blend;
}

/** Texture coordinates and the like are averaged. Joints can't be: the new vertex gets the strongest four of both. */
function blendRest(rest: Attribute[], from: number[], blend: (array: Float32Array, size: number) => Float32Array): Attribute[] {
  const sets = rest.filter(a => a.name.startsWith("JOINTS_")).map(j => ({ j, w: rest.find(a => a.name === "WEIGHTS_" + j.name.slice(7)) }));
  const out = rest.map(a => ({ ...a, array: a.name.startsWith("JOINTS_") ? a.array : blend(a.array, a.size) }));
  if (!sets.length) return out;
  const added = from.length / 2;
  const grow = (a: Attribute) => { const g = new Float32Array(a.array.length + added * a.size); g.set(a.array); return g; };
  const joints = sets.map(s => grow(s.j)), weights = sets.map(s => s.w ? grow(s.w) : undefined);
  for (let i = 0; i < added; i++) {
    const sum = new Map<number, number>();
    for (const v of [from[i * 2], from[i * 2 + 1]]) for (const { j, w } of sets) for (let k = 0; k < 4; k++) {
      const weight = w ? w.array[v * 4 + k] : 0, joint = j.array[v * 4 + k];
      if (weight > 0) sum.set(joint, (sum.get(joint) ?? 0) + weight);
    }
    const best = [...sum].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, sets.length * 4);
    const total = best.reduce((n, [, w]) => n + w, 0) || 1;
    for (const [n, [joint, weight]] of best.entries()) {
      const set = n >> 2, at = (sets[set].j.array.length / 4 + i) * 4 + (n & 3);
      joints[set][at] = joint;
      if (weights[set]) weights[set]![at] = weight / total;
    }
  }
  for (const [s, { j, w }] of sets.entries()) {
    out[rest.indexOf(j)].array = joints[s];
    if (w) out[rest.indexOf(w)].array = weights[s]!;
  }
  return out;
}

/** Takes a reshaped limb back to the part's own space, with normals and tangents that fit the new surface. */
function settle(body: Body, limb: Limb, toBody: number[]) {
  const { part, point } = limb, { p } = body;
  const back = invert(toBody);
  const position = new Float32Array(part.position.length);
  for (let v = 0, i = 0; v < point.length; v++, i += 3) {
    if (point[v] === NO_POINT) { position.set(part.position.subarray(i, i + 3), i); continue; }
    const [x, y, z] = [p[point[v] * 3], p[point[v] * 3 + 1], p[point[v] * 3 + 2]];
    for (let k = 0; k < 3; k++) {
      const now = back[k] * x + back[4 + k] * y + back[8 + k] * z + back[12 + k];
      // Going through the upright frame costs a rounding. A vertex that stayed put keeps its exact old value.
      const old = part.position[i + k];
      position[i + k] = Math.abs(now - old) <= 1e-6 * (Math.abs(old) + 1e-3) ? old : now;
    }
  }
  // Vertices on one point that faced the same way before belong to one smooth surface. Others are a hard edge.
  const group = new Uint32Array(point.length), first = new Map<number, number[]>();
  for (let v = 0; v < point.length; v++) {
    const same = first.get(point[v]);
    const n = part.normal, i = v * 3;
    const match = same?.find(o => n[o * 3] * n[i] + n[o * 3 + 1] * n[i + 1] + n[o * 3 + 2] * n[i + 2] > 0.985);
    group[v] = match ?? v;
    if (match === undefined) { if (same) same.push(v); else first.set(point[v], [v]); }
  }
  const sum = new Float64Array(position.length);
  for (let t = 0; t < part.index.length; t += 3) {
    const [a, b, c] = [part.index[t], part.index[t + 1], part.index[t + 2]];
    addFaceNormal(position, sum, a * 3, b * 3, c * 3, group[a] * 3, group[b] * 3, group[c] * 3);
  }
  const normal = new Float32Array(position.length);
  for (let v = 0; v < point.length; v++) {
    const g = group[v] * 3, empty = !(sum[g] || sum[g + 1] || sum[g + 2]);
    normal.set(empty ? part.normal.subarray(v * 3, v * 3 + 3) : normalize([sum[g], sum[g + 1], sum[g + 2]]), v * 3);
  }
  part.position = position;
  part.normal = normal;
  if (part.tangent) part.tangent = tangents(part);
}

/** Tangents from the texture coordinates (Lengyel, "Computing Tangent Space Basis Vectors for an Arbitrary Mesh", 2001). */
function tangents(part: Part): Float32Array {
  const { position: p, normal: n, index } = part;
  const old = part.tangent!, uv = part.rest.find(a => a.name === "TEXCOORD_0")?.array;
  const sum = new Float64Array(p.length);
  if (uv) for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [index[t], index[t + 1], index[t + 2]];
    const s1 = uv[b * 2] - uv[a * 2], s2 = uv[c * 2] - uv[a * 2], t1 = uv[b * 2 + 1] - uv[a * 2 + 1], t2 = uv[c * 2 + 1] - uv[a * 2 + 1];
    const det = s1 * t2 - s2 * t1;
    if (!det) continue;
    for (let k = 0; k < 3; k++) {
      const x = ((p[b * 3 + k] - p[a * 3 + k]) * t2 - (p[c * 3 + k] - p[a * 3 + k]) * t1) / det;
      sum[a * 3 + k] += x; sum[b * 3 + k] += x; sum[c * 3 + k] += x;
    }
  }
  const out = new Float32Array(old.length);
  for (let v = 0; v < p.length / 3; v++) {
    const i = v * 3, has = sum[i] || sum[i + 1] || sum[i + 2];
    const flat = ([x, y, z]: Vec3): Vec3 => { const d = x * n[i] + y * n[i + 1] + z * n[i + 2]; return [x - n[i] * d, y - n[i + 1] * d, z - n[i + 2] * d]; };
    let to = flat(normalize(has ? [sum[i], sum[i + 1], sum[i + 2]] : [old[v * 4], old[v * 4 + 1], old[v * 4 + 2]]));
    // What is left of one along the normal is rounding. Any direction at a right angle does better than none.
    if (Math.hypot(...to) < 1e-3) to = flat(Math.abs(n[i]) < 0.8 ? [1, 0, 0] : [0, 0, 1]);
    out.set(normalize(to), v * 4);
    out[v * 4 + 3] = old[v * 4 + 3];
  }
  return out;
}

/** An open-addressing table from whole-number positions to point numbers. */
class PointTable {
  private readonly slots: Int32Array;
  private readonly keys: Float64Array;
  constructor(expected: number) {
    let size = 16;
    while (size < expected * 2) size *= 2;
    this.slots = new Int32Array(size).fill(-1);
    this.keys = new Float64Array(size * 3);
  }
  /** The number of the point in a place. A new place gets the number `next`; -1 only looks.
   *  (Teschner, Heidelberger, Müller, Pomeranets and Gross, "Optimized Spatial Hashing for Collision Detection of
   *  Deformable Objects", 2003: the three primes.) */
  find(x: number, y: number, z: number, next: number): number {
    const last = this.slots.length - 1;
    let i = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & last;
    for (; this.slots[i] >= 0; i = i + 1 & last) {
      if (this.keys[i * 3] === x && this.keys[i * 3 + 1] === y && this.keys[i * 3 + 2] === z) return this.slots[i];
    }
    this.keys[i * 3] = x; this.keys[i * 3 + 1] = y; this.keys[i * 3 + 2] = z;
    return this.slots[i] = next;
  }
}
