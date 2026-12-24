// Parts that were changed in another program. A step of an edit names a small file with them (edits/parts/), and they
// take the place of the asset's own.
//
// takeParts() makes that file from a GLB that comes back: it finds out which part is which and what has changed, and
// brings it into the space of the asset's own parts. That happens once, on the developer's machine. The game and the
// builds only read the result, by the same code (partsIn).
import { GlbWriter, readGLB, type Glb, type Gltf } from "./glb.ts";
import { IDENTITY, invert, loadModel, multiply, through, writeSurface, type Look, type Model, type Part, type Vec3 } from "./model.ts";

/** What has changed on one part. `shape`: its new surface. `look`: the material's numbers that are others now. */
export interface Taken { part: string; primitive: number; shape?: Part; look?: Partial<Look> }

// A file is named after what is in it, so one with a known name never has to be read again.
const known = new Map<string, Uint8Array | Taken[]>();
export const hasParts = (name: string) => known.has(name);
export function addParts(name: string, bytes: Uint8Array) { if (!known.has(name)) known.set(name, bytes); }

/** The parts in the file of this name, which addParts() has been given. */
export function partsIn(name: string): Taken[] {
  let parts = known.get(name) ?? [];
  if (parts instanceof Uint8Array) {
    const glb = readGLB(parts), { parts: shapes } = loadModel(glb), list = (glb.json.asset as { extras?: { parts?: (Omit<Taken, "shape"> & { node?: number })[] } }).extras?.parts ?? [];
    known.set(name, parts = list.map(({ node, ...t }) => ({ ...t, shape: node === undefined ? undefined : shapes.find(s => s.node === node) })));
  }
  return parts;
}

/** `file`: what goes into edits/parts. `changed`: the names of the parts that are in it. `kept`: parts that stay as they
 *  are, because the other file does not have them. `whole`: it has all of them. */
export interface Found { file: Uint8Array; changed: string[]; kept: string[]; whole: boolean; warnings: string[] }

/** `source`: the asset's own file. `now`: how it looks with the edits so far, which is what the other program was given.
 *  `other`: what it made of that. `only`: the one part that is to be replaced. */
export function takeParts(source: Uint8Array, now: Model, other: Uint8Array, only?: string): Found {
  const from = readGLB(source), to = readGLB(other), model = loadModel(to), warnings: string[] = [], list: (Omit<Taken, "shape"> & { node?: number })[] = [];
  if (model.skipped.length) throw new Error(`The file has parts that can't be read: ${model.skipped.join(", ")}. Save it as an ordinary GLB, without compression.`);
  if (!model.parts.length) throw new Error("The file has no parts in it.");
  const mine = only === undefined ? now.parts : now.parts.filter(p => p.name.toLowerCase() === only.toLowerCase());
  if (!mine.length) throw new Error(`There is no part ${only}. Parts: ${names(now.parts)}.`);
  const pairs = match(mine, only !== undefined && model.parts.some(p => p.name.toLowerCase() === only.toLowerCase()) ? model.parts.filter(p => p.name.toLowerCase() === only.toLowerCase()) : model.parts, only);
  const w = new GlbWriter({ json: { asset: { version: "2.0", generator: "ThreeRT live edit" }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [] } as Gltf, bin: new Uint8Array(0), extra: [] });
  const changed = new Set<string>();
  for (const [part, theirs] of pairs) {
    const shape = surface(part, theirs, from, to, warnings), look = lookOf(part, theirs, warnings);
    if (!shape && !look) continue;
    changed.add(part.name);
    let node: number | undefined;
    if (shape) {
      const target = { attributes: {}, ...(shape.targets.length ? { targets: shape.targets.map(() => ({})) } : {}) };
      writeSurface(w, target, shape, {});
      const mesh = w.json.meshes!.push({ name: part.name, primitives: [target] }) - 1;
      node = w.json.nodes!.push({ name: part.name, mesh, matrix: part.toAsset }) - 1;
      w.json.scenes![0].nodes!.push(node);
    }
    list.push({ part: part.name, primitive: part.primitive, ...(node === undefined ? {} : { node }), ...(look ? { look } : {}) });
  }
  Object.assign(w.json.asset, { extras: { parts: list } });
  const kept = [...new Set(mine.filter(p => !pairs.has(p)).map(p => p.name))];
  return { file: w.finish(), changed: [...changed], kept, whole: only === undefined && !kept.length, warnings };
}

const names = (parts: Part[]) => [...new Set(parts.map(p => p.name))].join(", ");
/** A name without what programs add to the second of two: "Wheel.001" and "Wheel 2" are both a wheel. */
const plain = (name: string) => name.toLowerCase().replace(/[._ ]+\d+$/, "");
const middle = ({ position: p, toAsset: m }: Part): Vec3 => {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = m[k] * p[i] + m[4 + k] * p[i + 1] + m[8 + k] * p[i + 2] + m[12 + k];
    if (v < min[k]) min[k] = v;
    if (v > max[k]) max[k] = v;
  }
  return min.map((v, k) => (v + max[k]) / 2) as Vec3;
};
const apart = (a: Vec3, b: Vec3) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** Which part of the asset each part of the other file is: by its name, then by a name that is nearly the same and its
 *  material, and among equals by its place. */
function match(mine: Part[], theirs: Part[], only?: string): Map<Part, Part> {
  const out = new Map<Part, Part>(), left = new Set(theirs), open = () => mine.filter(p => !out.has(p)), at = new Map([...mine, ...theirs].map(p => [p, middle(p)]));
  const rounds: ((a: Part, b: Part) => boolean)[] = [
    (a, b) => a.name === b.name && a.look.name === b.look.name && a.primitive === b.primitive, (a, b) => a.name === b.name && a.look.name === b.look.name, (a, b) => a.name === b.name && a.primitive === b.primitive,
    (a, b) => plain(a.name) === plain(b.name) && a.look.name === b.look.name, (a, b) => plain(a.name) === plain(b.name),
  ];
  for (const fits of rounds) {
    const near = open().flatMap(a => [...left].filter(b => fits(a, b)).map(b => ({ a, b, far: apart(at.get(a)!, at.get(b)!) })));
    for (const { a, b } of near.sort((x, y) => x.far - y.far)) if (!out.has(a) && left.delete(b)) out.set(a, b);
  }
  // With one of each left over there is no doubt, whatever it is called now.
  if (left.size === 1 && open().length === 1) { out.set(open()[0], [...left][0]); left.clear(); }
  if (left.size) {
    const rest = open();
    throw new Error(`The file has ${left.size === 1 ? "a part" : "parts"} that ${only ?? "the asset"} does not have: ${names([...left])}. New parts can't be added yet. ` +
      (rest.length ? `Give it the name of the part that it is to replace (${names(rest)}), or name that one with --part.` : `Join it to one of ${names(mine)} in the other program.`));
  }
  return out;
}

const same = (a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined, by: number) => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > by) return false;
  return true;
};

/** The other file's surface in the part's own space, or undefined when it is the one that the part has already. */
function surface(part: Part, theirs: Part, from: Glb, to: Glb, warnings: string[]): Part | undefined {
  const { name } = part, away = multiply(invert(part.toAsset), theirs.toAsset), s = { ...theirs, ...through(theirs, away, away.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-6)) };
  for (const list of [s.position, s.normal]) for (const v of list) if (!Number.isFinite(v)) throw new Error(`The surface of ${name} is broken in the file: it has a number that is none.`);
  if (!s.index.length) throw new Error(`${name} has no triangles in the file.`);
  for (const v of s.index) if (v * 3 >= s.position.length) throw new Error(`The surface of ${name} is broken in the file: a triangle has a corner that is not there.`);
  let size = 0;
  for (const v of part.position) size = Math.max(size, Math.abs(v));
  const uv = (p: Part) => p.rest.find(r => r.name === "TEXCOORD_0")?.array, white = !part.color && s.color?.every(v => v > 0.999);
  if (white) s.color = undefined;
  if (same(s.position, part.position, size * 1e-5) && same(s.index, part.index, 0) && same(s.normal, part.normal, 0.02) && (!s.color || same(s.color, part.color, 1 / 200)) && (!part.look.textured || !uv(s) || same(uv(s), uv(part), 1e-4))) return;
  if (part.targets.length !== s.targets.length || part.targets.some((t, i) => Object.keys(t).some(k => !s.targets[i][k]))) {
    throw new Error(`${name} has ${part.targets.length || "no"} shape keys in the asset and ${s.targets.length || "none"} in the file. The game moves them, so they have to stay as they are.`);
  }
  if (part.skinned) {
    if (!theirs.skinned) throw new Error(`${name} hangs on bones in the asset and not in the file. Save it with its skeleton.`);
    bones(name, s, jointsOf(from, part), jointsOf(to, theirs));
  }
  if (!uv(s) && uv(part) && part.look.textured) warnings.push(`The file has no texture coordinates for ${name}. They come from the nearest places of the old surface, so its picture can be distorted.`);
  // What the engine and the game know the part by stays: the same attributes, in the same formats.
  const rest = part.rest.flatMap(r => { const own = s.rest.find(o => o.name === r.name && o.size === r.size); return own ? [{ ...r, array: own.array }] : []; });
  const out: Part = { ...s, name, look: part.look, rest, tangent: part.tangent && s.tangent, targets: part.targets.map((t, i) => Object.fromEntries(Object.keys(t).map(k => [k, s.targets[i][k]]))) };
  if (!part.stretch) return out;
  // The scale of an animated object is above its skeleton, and goes on when a step before this one gets another number.
  return { ...out, ...through({ ...out, skinned: false }, multiply(multiply(invert(part.toAsset), invert(part.stretch)), part.toAsset)) };
}

/** The names of the bones that a skinned part's vertices go by. */
function jointsOf({ json }: Glb, part: Part): string[] {
  const nodes = json.nodes!;
  return json.skins![nodes[part.node].skin!].joints.map(j => nodes[j].name ?? `node ${j}`);
}

/** Has the vertices go by the asset's list of bones, in case the other program has written them in another order. */
function bones(name: string, s: Part, mine: string[], theirs: string[]) {
  if (mine.join("\n") === theirs.join("\n")) return;
  s.rest = s.rest.map(j => {
    if (!j.name.startsWith("JOINTS_")) return j;
    const weights = s.rest.find(r => r.name === "WEIGHTS_" + j.name.slice(7))?.array;
    return { ...j, array: j.array.map((n, i) => {
      if (!weights?.[i]) return 0;
      const at = mine.indexOf(theirs[n]);
      if (at < 0) throw new Error(`${name} hangs on a bone ${theirs[n]} in the file, which the asset does not have.`);
      return at;
    }) };
  });
}

/** The material's numbers that are others in the file. */
function lookOf(part: Part, theirs: Part, warnings: string[]): Partial<Look> | undefined {
  // A program that writes no materials has nothing to say about them.
  if (theirs.material < 0) return;
  const a = part.look, b = theirs.look, out: Partial<Look> = {}, near = (x: number, y: number) => Math.abs(x - y) < 1e-3;
  if (a.textured !== b.textured || !!a.shineTextured !== !!b.shineTextured) {
    warnings.push(`${part.name} has ${b.textured && !a.textured ? "a picture" : "other pictures"} in the file. Pictures are not taken over yet, so its material stays as it is.`);
    return;
  }
  if (!a.color.every((v, i) => near(v, b.color[i]))) out.color = b.color;
  if (!near(a.roughness, b.roughness)) out.roughness = b.roughness;
  if (!near(a.metalness, b.metalness)) out.metalness = b.metalness;
  if (!a.emissive.every((v, i) => near(v, b.emissive[i]))) out.emissive = b.emissive;
  if (!near(a.glow, b.glow) && b.emissive.some(v => v > 0)) out.glow = b.glow;
  return Object.keys(out).length ? out : undefined;
}
