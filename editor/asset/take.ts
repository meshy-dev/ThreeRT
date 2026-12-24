// Takes over what another program has made of an asset: finds out which part of its file is which, what has changed, and
// brings that into the space of the asset's own parts, as a small file that a "replace" step names (parts.ts).
import { GlbWriter, readGLB, type Glb, type Gltf, type GltfMaterial, type TextureShift } from "./glb.ts";
import { IDENTITY, invert, loadModel, multiply, nearest, normalize, pick, through, unstretched, volume, writeSurface, type Attribute, type Look, type Model, type Part, type Vec3 } from "./model.ts";
import type { Listed } from "./parts.ts";
import { Given, infoOf, pictureIn, pictureNow, putPicture, sameBytes, SLOTS, slots, type Picture, type Slot } from "./pictures.ts";

/** `file`: what goes into edits/parts. `changed`: the names of the parts that are in it. `kept`: parts that stay as they
 *  are, because the other file does not have them. `whole`: it says everything about every part. */
export interface Found { file: Uint8Array; changed: string[]; kept: string[]; whole: boolean; warnings: string[] }

/** `source`: the asset's own file. `now`: how it looks with the edits so far, which is what the other program was given.
 *  `other`: what it made of that. `only`: the one part that is to be replaced. `same`: whether two pictures show the same;
 *  programs often write them anew. */
export function takeParts(source: { bytes: Uint8Array; model: Model }, now: Model, other: Uint8Array, only?: string, same: (a: Uint8Array, b: Uint8Array) => boolean = sameBytes): Found {
  const from = readGLB(source.bytes), to = readGLB(other), model = loadModel(to), warnings: string[] = [], list: Listed[] = [];
  const unread = model.skipped.filter(s => !now.skipped.includes(s)), advice = unread.some(s => /compressed/.test(s)) ? " Save it without compression." : "";
  if (!model.parts.length) throw new Error(unread.length ? `The file has no part that can be read: ${unread.join(", ")}.${advice}` : "The file has no parts in it.");
  const wanted = only === undefined ? now.parts : now.parts.filter(p => p.name.toLowerCase() === only.toLowerCase());
  if (!wanted.length) throw new Error(`There is no part ${only}. Parts: ${names(now.parts)}.`);
  const pairs = match(from, now.parts, to, model.parts, only === undefined ? undefined : wanted, warnings), gone = wanted.filter(p => !pairs.has(p));
  const hidden = unread.filter(s => gone.some(p => s.toLowerCase().startsWith(p.name.toLowerCase())));
  if (hidden.length) throw new Error(`The file has a part that can't be read: ${hidden.join(", ")}.${advice}`);
  if (unread.length) warnings.push(`Left out, as it can't be read: ${unread.join(", ")}.`);
  if (only !== undefined && gone.length) throw new Error(`The file has no part ${wanted[0].name}. It has ${names(model.parts)}. Give the one that is to replace ${wanted[0].name} that name in the other program.`);
  const w = new GlbWriter({ json: { asset: { version: "2.0", generator: "ThreeRT live edit" }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [] } as Gltf, bin: new Uint8Array(0), extra: [] });
  const changed = new Set<string>(), given = new Given(), without: string[] = [];
  let whole = only === undefined && !gone.length;
  for (const part of wanted) {
    const theirs = pairs.get(part), was = source.model.parts.find(p => p.id === part.id)!;
    if (!theirs) continue;
    // A program that writes no materials or no colours has nothing to say about them.
    const { news, left, refused } = picturesOf(part, theirs, from, to, same, warnings);
    if (left && theirs.material >= 0) without.push(part.name);
    whole &&= theirs.material >= 0 && !left && !refused && (!part.color || !!theirs.color) && part.rest.every(r => theirs.rest.some(o => o.name === r.name));
    const shape = surface(part, was, theirs, from, to, news, warnings), look = lookOf(part, theirs, news, left || refused, warnings);
    // Vertex colours go with the material's own, and an earlier step that has set both can still change or go.
    const base = shape?.color && (part.color !== was.color || part.look.color.some((v, i) => v !== was.look.color[i])) ? { color: (theirs.material < 0 ? part : theirs).look.color } : {}, numbers = { ...base, ...look };
    if (!shape && !look) continue;
    changed.add(part.name);
    const { pictures, ...own } = { ...numbers, pictures: news.size ? put(news, theirs.look.name, w, given) : undefined };
    let node: number | undefined;
    if (shape) {
      const target = { attributes: {}, ...(shape.targets.length ? { targets: shape.targets.map(() => ({})) } : {}) };
      writeSurface(w, target, shape, {});
      const mesh = w.json.meshes!.push({ name: part.name, primitives: [target] }) - 1;
      node = w.json.nodes!.push({ name: part.name, mesh, matrix: part.toAsset }) - 1;
      w.json.scenes![0].nodes!.push(node);
    }
    list.push({ part: part.name, primitive: part.primitive, ...(node === undefined ? {} : { node }), ...(shape && part.skinned ? { bones: part.hangs!.map(b => b.name) } : {}), ...(pictures || Object.keys(own).length ? { look: { ...own, ...(pictures ? { pictures } : {}) } } : {}) });
  }
  if (without.length) warnings.push(`The file lacks pictures that ${[...new Set(without)].join(", ")} has in the asset. Those stay.`);
  Object.assign(w.json.asset, { extras: { parts: list } });
  return { file: w.finish(), changed: [...changed], kept: [...new Set(gone.map(p => p.name))], whole, warnings };
}

const names = (parts: Part[]) => [...new Set(parts.map(p => p.name))].join(", ");

// ------------------------------------------------------------------------------------------------ which part is which

/** A name without what some programs, and three.js, take out or write in another way: "Bone 0" is Bone_0 there. */
const bare = (name: string) => name.toLowerCase().replace(/[\s_.:/[\]-]+/g, "") || name;
/** The box around the triangles of a part, in the asset's space. */
function boxOf({ position: p, index, toAsset: m }: Part): number[] {
  const out = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const v of index) for (let k = 0; k < 3; k++) {
    const x = m[k] * p[v * 3] + m[4 + k] * p[v * 3 + 1] + m[8 + k] * p[v * 3 + 2] + m[12 + k];
    if (x < out[k]) out[k] = x;
    if (x > out[3 + k]) out[3 + k] = x;
  }
  return out;
}

/** Which part of the asset each part of the other file is. `wanted`: the only one that is asked for, by all its materials. */
function match(from: Glb, mine: Part[], to: Glb, theirs: Part[], wanted: Part[] | undefined, warnings: string[]): Map<Part, Part> {
  const out = new Map<Part, Part>(), left = new Set(theirs), all = [...mine, ...theirs], boxes = new Map(all.map(p => [p, boxOf(p)]));
  // A name without what programs add to the second of two: "Wheel.001" and "Wheel 2" are both a wheel.
  const lows = new Map(all.map(p => [p, bare(p.name)])), plains = new Map(all.map(p => [p, bare(p.name.replace(/[._ ]+\d+$/, ""))])), low = (p: Part) => lows.get(p)!, plain = (p: Part) => plains.get(p)!;
  const apart = (a: Part, b: Part) => { const v = boxes.get(b)!; return boxes.get(a)!.reduce((n, x, i) => n + (x - v[i]) ** 2, 0); };
  const size = Math.max(...mine.flatMap(p => { const b = boxes.get(p)!; return [0, 1, 2].map(k => b[3 + k] - b[k]); })), there = (a: Part, b: Part) => apart(a, b) < (size * 1e-3) ** 2;
  // Programs number parts anew when a name is taken already, and so does loadModel(). The number in a name is only to be
  // relied on where every such part of the file has one that the asset has too, and each only once.
  const given = (glb: Glb, p: Part) => glb.json.nodes![p.node].name || glb.json.meshes![p.mesh].name, known = new Set(mine.map(p => p.name));
  const shaky = new Set([...mine.filter(p => given(from, p) !== p.name), ...theirs.filter(p => given(to, p) !== p.name || !known.has(p.name))].map(plain));
  const alike = (a: Part, b: Part) => plain(a) === plain(b) || low(a) === plain(b) || low(a) === low(b), sure = (a: Part, b: Part) => a.name === b.name && !shaky.has(plain(b));
  const rounds: ((a: Part, b: Part) => boolean)[] = [(a, b) => alike(a, b) && there(a, b), (a, b) => sure(a, b) && a.primitive === b.primitive, sure, (a, b) => low(a) === low(b) || low(a) === plain(b), alike];
  // Without names, only parts of the same material or in the same place are taken for each other.
  rounds.push((a, b) => !given(to, b) && (a.look.name === b.look.name || there(a, b)));
  for (const dyed of [true, false]) for (const fits of rounds) {
    const near = mine.filter(a => !out.has(a)).flatMap(a => [...left].filter(b => (!dyed || a.look.name === b.look.name) && fits(a, b)).map(b => ({ a, b, far: there(a, b) ? 0 : apart(a, b), odd: (a.name === b.name ? 0 : 2) + (a.primitive === b.primitive ? 0 : 1) })));
    for (const { a, b } of near.sort((x, y) => x.far - y.far || x.odd - y.odd)) if (!out.has(a) && left.delete(b)) out.set(a, b);
  }
  // With one on each side, or one on top of the others for the part that was asked for, there is no doubt, whatever it is called.
  const open = (wanted ?? mine).filter(p => !out.has(p)), [one] = left;
  if (left.size === 1 && open.length === 1 && (wanted ? wanted.length === 1 && !known.has(one.name) : mine.length === 1 && theirs.length === 1)) {
    warnings.push(`${one.name} was taken for ${open[0].name}.`);
    out.set(open[0], one);
    left.clear();
  }
  for (const b of left) {
    const [a] = [...out].find(([, o]) => o.node === b.node) ?? [];
    if (!a || (wanted && !wanted.includes(a))) continue;
    const had = mine.filter(p => p.node === a.node).length;
    throw new Error(`${a.name} has ${theirs.filter(p => p.node === b.node).length} materials in the file and ${had} in the asset. Give it ${had === 1 ? "one material" : `the same ${had}`} in the other program.`);
  }
  if (left.size && !wanted) {
    throw new Error(`The file has ${left.size === 1 ? "a part" : "parts"} that the asset does not have: ${names([...left])}. New parts can't be added yet. ` +
      (open.length ? `Give it the name of the part that it is to replace (${names(open)})${left.size === 1 ? ", or name that one with --part" : ""}.` : `Join it to one of ${names(mine)} in the other program.`));
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ what has changed

/** The other file's surface in the part's own space, or undefined when it is the one that the part has already. */
function surface(part: Part, was: Part, theirs: Part, from: Glb, to: Glb, news: News, warnings: string[]): Part | undefined {
  // An animated object's scale is above its skeleton, in the game and in a file. The vertices are without it here.
  const { name } = part, mine = unstretched(part, was), away = way(part, theirs), s: Part = { ...theirs, ...through(theirs, away, away.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-6)) };
  for (const list of [s.position, s.normal]) for (const v of list) if (!Number.isFinite(v)) throw new Error(`The surface of ${name} is broken in the file: it has a number that is none.`);
  if (!s.index.length) throw new Error(`${name} has no triangles in the file.`);
  for (const v of s.index) if (v * 3 >= s.position.length) throw new Error(`The surface of ${name} is broken in the file: a triangle has a corner that is not there.`);
  if (part.skinned && !theirs.skinned) throw new Error(`${name} hangs on bones in the asset and not in the file. Save it with its skeleton.`);
  if (part.targets.length !== s.targets.length) throw new Error(`${name} has ${part.targets.length || "no"} shape keys in the asset and ${s.targets.length || "none"} in the file. The game moves them, so they have to stay as they are.`);
  const uv = (p: Part) => p.rest.find(r => r.name === "TEXCOORD_0"), plainWhite = !part.color && s.color?.every(v => v > 0.999), smooth = to.json.meshes![theirs.mesh].primitives[theirs.primitive].attributes.NORMAL !== undefined;
  if (plainWhite) s.color = undefined;
  if (!news.get("color")) s.rest = placed(s.rest, from, part, to, theirs);
  if (part.skinned) s.rest = weighed(name, s, mine, theirs.hangs!.map(b => b.name), part.hangs!.map(b => b.name));
  // Places in the asset's space are rounded to 32 bits, there or here. That can be a lot for a door knob in a landscape.
  const scale = (m: number[]) => Math.cbrt(Math.abs(volume(m))), most = (list: ArrayLike<number>) => { let n = 0; for (let i = 0; i < list.length; i++) n = Math.max(n, Math.abs(list[i])); return n; };
  const size = most(mine.position), reach = Math.max(most(boxOf(part)), most(theirs.position) * scale(theirs.toAsset)) / scale(part.toAsset);
  const by = size * 1e-5 + reach * 3e-7;
  // The first picture on a part needs places on it for every vertex.
  const more = [...new Set([...news.values()].flatMap(p => p ? [placesOf(p)] : []))].filter(name => !part.rest.some(r => r.name === name));
  if (!more.length && alike(mine, s, by, smooth)) return;
  let out = compact(s);
  const wrong = smooth ? misled(mine).size ? undefined : misled(out) : new Map(faces(out));
  if (wrong?.size) out = mend(out, wrong);
  if (wrong?.size && smooth) warnings.push(`${wrong.size === 1 ? "A triangle" : `${wrong.size} triangles`} of ${name} had normals in the file that point somewhere else. They have new ones.`);
  if (!uv(out) && uv(part) && part.look.textured && !news.get("color")) warnings.push(`The file has no texture coordinates for ${name}. They come from the nearest places of the old surface, so its picture can be distorted.`);
  if (out.color && part.color && !painted(mine, out, by)) out.color = undefined;
  // What the engine and the game know the part by stays: the same attributes, in the same formats as long as they fit.
  const fits = ({ integer, normalized }: Attribute, a: Float32Array) => !integer || a.every(v => v >= -1e-3 && v <= (normalized ? 1.001 : integer === "u8" ? 255 : 65535));
  const rest = part.rest.flatMap(r => {
    const own = out.rest.find(o => o.name === r.name && o.size === r.size);
    return !own ? [] : [fits(r, own.array) ? { name: r.name, size: r.size, integer: r.integer, normalized: r.normalized, array: own.array } : { name: r.name, size: r.size, array: own.array }];
  });
  for (const name of more) { const { array, size } = out.rest.find(o => o.name === name)!; rest.push({ name, size, array }); }
  // A key without its own normals does not bend the light.
  const targets = part.targets.map((t, i) => Object.fromEntries(Object.keys(t).map(k => [k, out.targets[i][k] ?? new Float32Array(out.position.length)])));
  return { ...out, name, look: part.look, rest, tangent: part.tangent && out.tangent, targets };
}

/** From the vertices in the other file to those of the asset, without the scale above its skeleton. */
function way(part: Part, theirs: Part): number[] {
  const over = part.stretch ?? IDENTITY, bone = part.hangs?.find(b => !/^node \d+$/.test(b.name) && theirs.hangs?.some(o => bare(o.name) === bare(b.name))), other = bone && theirs.hangs!.find(o => bare(o.name) === bare(bone.name));
  if (!bone || !other) return multiply(invert(multiply(over, part.toAsset)), theirs.toAsset);
  // A file can be saved in the middle of a movement, and another program puts the bones back to where they were tied to
  // the surface. What turns or moves the bones is no change of what hangs on them. Another scale is: that of the whole.
  const back = multiply(multiply(over, bone.world), invert(other.world)), rigid = [0, 4, 8].every(i => [0, 4, 8].every(j => Math.abs(back[i] * back[j] + back[i + 1] * back[j + 1] + back[i + 2] * back[j + 2] - (i === j ? 1 : 0)) < 1e-3)) && volume(back) > 0;
  return multiply(multiply(invert(multiply(over, bone.carries)), rigid ? back : IDENTITY), other.carries);
}

/** The pictures that are others in the file. Undefined for one that has gone with them. */
type News = Map<Slot, Picture | undefined>;
/** The numbers per vertex that say where on this picture each of them is. */
const placesOf = ({ info }: Picture) => `TEXCOORD_${info.extensions?.KHR_texture_transform?.texCoord ?? info.texCoord ?? 0}`;

const shiftOf = (glb: Glb, material: number) => infoOf(glb.json.materials?.[material], "color")?.extensions?.KHR_texture_transform;

/** Which pictures of a part are others now. `left`: the file has fewer, and nothing that says why, so they stay.
 *  `refused`: it has one that can't be taken over. */
function picturesOf(part: Part, theirs: Part, from: Glb, to: Glb, same: (a: Uint8Array, b: Uint8Array) => boolean, warnings: string[]): { news: News; left: boolean; refused: boolean } {
  const news: News = new Map(), gone: Slot[] = [];
  let refused = false;
  for (const slot of slots) {
    const own = pictureNow(from, part.material, part.look.pictures, slot), other = pictureIn(to, theirs.material, slot), stays = (why: string) => { refused = true; warnings.push(`The picture for ${part.name}'s ${SLOTS[slot][1]} ${why}`); };
    if (!other) { if (own) gone.push(slot); }
    else if (typeof other === "string") { if (typeof own !== "string") stays(`${other} in the file, so it was not taken over. Save the file with PNG or JPEG pictures inside.`); }
    else if (own && typeof own !== "string" && (own.bytes === other.bytes || same(own.bytes, other.bytes))) continue;
    else if (!theirs.rest.some(r => r.name === placesOf(other))) stays("has no texture coordinates in the file, so it was not taken over.");
    else news.set(slot, other);
  }
  // With another picture come other places on it, and those that the file does not have any more would be wrong there.
  if (news.size) for (const slot of gone) news.set(slot, undefined);
  // When the asset's own colour picture stays, the places are brought to how that one counts them (`placed`).
  const shift = shiftOf(to, theirs.material), mine = shiftOf(from, part.material);
  if (shift && !shift.rotation && !mine?.rotation && !news.get("color")) for (const [slot, p] of news) if (JSON.stringify(p?.info.extensions?.KHR_texture_transform) === JSON.stringify(shift)) news.set(slot, { ...p!, info: { ...p!.info, extensions: mine && { KHR_texture_transform: mine } } });
  return { news, left: !news.size && !!gone.length, refused };
}

/** Writes them into the file of the taken parts. */
function put(news: News, name: string, w: GlbWriter, given: Given): Partial<Record<Slot, number | null>> {
  const m: GltfMaterial = { name };
  for (const [slot, picture] of news) if (picture) putPicture(w, m, slot, picture, given);
  const all = w.json.materials ??= [], known = all.findIndex(o => JSON.stringify(o) === JSON.stringify(m)), at = known < 0 ? all.push(m) - 1 : known;
  return Object.fromEntries([...news].map(([slot, picture]) => [slot, picture ? at : null]));
}

/** The other file's numbers per vertex, with the place on the picture as the asset's material counts it. */
function placed(rest: Attribute[], from: Glb, part: Part, to: Glb, theirs: Part): Attribute[] {
  const news = shiftOf(to, theirs.material), own = shiftOf(from, part.material);
  // A program that does not know of such a shift leaves it out and the numbers alone.
  if (!news || news.rotation || own?.rotation) return rest;
  const by = (s: TextureShift | undefined, k: number) => [s?.scale?.[k] ?? 1, s?.offset?.[k] ?? 0], [[a, p], [b, q]] = [0, 1].map(k => by(news, k)), [[c, r], [d, t]] = [0, 1].map(k => by(own, k));
  if (!c || !d || same([a, b, p, q], [c, d, r, t], 1e-6)) return rest;
  return rest.map(o => o.name !== "TEXCOORD_0" ? o : { ...o, array: o.array.map((v, i) => i & 1 ? (v * b + q - t) / d : (v * a + p - r) / c) });
}

const sets = (rest: Attribute[], count = Infinity) => rest.filter(a => a.name.startsWith("JOINTS_")).slice(0, count).map(j => ({ j, w: rest.find(a => a.name === "WEIGHTS_" + j.name.slice(7)) }));

/** Has the vertices go by the asset's own list of bones: the strongest of them that it has room for, with a sum of 1. */
function weighed(name: string, s: Part, mine: Part, theirs: string[], bones: string[]): Attribute[] {
  const given = sets(s.rest), own = sets(mine.rest), loose = bones.map(bare), to = theirs.map(b => bones.includes(b) ? bones.indexOf(b) : loose.indexOf(bare(b))), count = s.position.length / 3;
  const out = own.map(({ j, w }) => ({ j: { ...j, array: new Float32Array(count * 4) }, w: { ...(w ?? { name: "WEIGHTS_" + j.name.slice(7), size: 4 }), array: new Float32Array(count * 4) } }));
  for (let v = 0; v < count; v++) {
    const sum = new Map<number, number>();
    for (const { j, w } of given) for (let k = v * 4; k < v * 4 + 4; k++) if (w && w.array[k] > 0) {
      const bone = to[j.array[k]];
      if (!(bone >= 0)) throw new Error(`${name} hangs on a bone ${theirs[j.array[k]]} in the file, which the asset does not have.`);
      sum.set(bone, (sum.get(bone) ?? 0) + w.array[k]);
    }
    const best = [...sum].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, out.length * 4), total = best.reduce((n, [, w]) => n + w, 0);
    if (!total) best.push([0, 1]);
    for (const [n, [bone, weight]] of best.entries()) { const { j, w } = out[n >> 2], at = v * 4 + (n & 3); j.array[at] = bone; w.array[at] = weight / (total || 1); }
  }
  return [...s.rest.filter(a => !/^(JOINTS|WEIGHTS)_/.test(a.name)), ...out.flatMap(({ j, w }) => [j, w])];
}

const same = (a: ArrayLike<number>, b: ArrayLike<number>, by: number) => a.length === b.length && Array.prototype.every.call(a, (v: number, i: number) => Math.abs(v - b[i]) <= by);
const mix = (x: number, y: number, z: number) => Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);

/** Whether two surfaces are the same but for rounding, in whatever order the triangles and their corners come. What the
 *  second does not have, such as colours, does not count. `by`: how far apart one place may be in both. */
function alike(a: Part, b: Part, by: number, smooth: boolean): boolean {
  const lists: [ArrayLike<number>, ArrayLike<number>, number, number][] = [[a.position, b.position, 3, by]];
  if (smooth) lists.push([a.normal, b.normal, 3, 0.02]);
  if (b.color) { if (!a.color) return false; lists.push([a.color, b.color, 4, 1 / 200]); }
  for (const r of a.rest) if (/^TEXCOORD_/.test(r.name)) { const o = b.rest.find(o => o.name === r.name); if (o) lists.push([r.array, o.array, 2, 1e-4]); }
  for (const [i, t] of a.targets.entries()) if (t.POSITION && b.targets[i].POSITION) lists.push([t.POSITION, b.targets[i].POSITION, 3, by]);
  const hold = a.skinned ? sets(a.rest) : [], held = sets(b.rest, hold.length);
  const weight = (sets: typeof held, v: number, bone: number) => { let sum = 0; for (const { j, w } of sets) for (let k = v * 4; k < v * 4 + 4; k++) if (j.array[k] === bone) sum += w?.array[k] ?? 0; return sum; };
  const corner = (v: number, w: number) => lists.every(([p, q, size, by]) => { for (let k = 0; k < size; k++) if (!(Math.abs(p[v * size + k] - q[w * size + k]) <= by)) return false; return true; }) &&
    hold.every(({ j, w: weights }) => { for (let k = v * 4; k < v * 4 + 4; k++) if (weights!.array[k] > 0 && Math.abs(weight(hold, v, j.array[k]) - weight(held, w, j.array[k])) > 0.01) return false; return true; });
  const real = ({ position: p, index }: Part) => Array.from({ length: index.length / 3 }, (_, t) => t * 3).filter(t => [0, 1, 2].every(c => { const v = index[t + c] * 3, w = index[t + (c + 1) % 3] * 3; return Math.abs(p[v] - p[w]) > by || Math.abs(p[v + 1] - p[w + 1]) > by || Math.abs(p[v + 2] - p[w + 2]) > by; }));
  const mine = real(a), theirs = real(b);
  if (mine.length !== theirs.length) return false;
  const turned = (t: number, u: number) => [0, 1, 2].some(r => [0, 1, 2].every(c => corner(a.index[t + c], b.index[u + (c + r) % 3])));
  if (mine.every((t, i) => turned(t, theirs[i]))) return true;
  // By the sum of its corners, each triangle has a cell. Rounding can put it into the one beside it.
  const cell = by * 16, middle = ({ position: p, index }: Part, t: number) => [0, 1, 2].map(k => (p[index[t] * 3 + k] + p[index[t + 1] * 3 + k] + p[index[t + 2] * 3 + k]) / cell);
  const heads = new Map<number, number>(), next = new Int32Array(theirs.length).fill(-1), taken = new Uint8Array(theirs.length);
  for (const [i, u] of theirs.entries()) { const [x, y, z] = middle(b, u).map(Math.floor), key = mix(x, y, z); next[i] = heads.get(key) ?? -1; heads.set(key, i); }
  return mine.every(t => {
    const m = middle(a, t), at = m.map(Math.floor), beside = m.map((v, k) => v - at[k] < 0.5 ? -1 : 1);
    for (let n = 0; n < 8; n++) {
      const [x, y, z] = at.map((v, k) => n >> k & 1 ? v + beside[k] : v);
      for (let i = heads.get(mix(x, y, z)) ?? -1; i >= 0; i = next[i]) if (!taken[i] && turned(t, theirs[i])) { taken[i] = 1; return true; }
    }
    return false;
  });
}

/** Whether somebody has changed the colours of the vertices, too. If not, they go on following the steps that made them,
 *  and what the game shows of them. On what is new, a program copies or mixes the ones that were there. */
function painted(was: Part, now: Part, by: number): boolean {
  const near = nearest(was.position, was, now.position, now.normal), a = was.color!, b = now.color!, count = near.length, min = [1, 1, 1, 1], max = [0, 0, 0, 0];
  for (let i = 0; i < a.length; i++) { min[i % 4] = Math.min(min[i % 4], a[i]); max[i % 4] = Math.max(max[i % 4], a[i]); }
  let kept = 0;
  for (let v = 0; v < count; v++) {
    const stays = [0, 1, 2].every(k => Math.abs(was.position[near[v] * 3 + k] - now.position[v * 3 + k]) <= by);
    for (let k = 0; k < 4; k++) { const c = b[v * 4 + k], o = a[near[v] * 4 + k]; if (stays ? Math.abs(c - o) > 1 / 200 : c < min[k] - 1 / 200 || c > max[k] + 1 / 200) return true; }
    if (stays) kept++;
  }
  // When most of it is new, there is not enough of the old one to tell.
  return kept * 2 < count;
}

/** A part with other vertices: these ones of its own, with some normals changed. */
function gather(part: Part, from: Uint32Array, index: Uint32Array, normal = pick(part.normal, 3, from)): Part {
  const { position, tangent, color, fade, rest, targets } = part, of = (a: Float32Array, size: number) => pick(a, size, from);
  return { ...part, index, normal, position: of(position, 3), tangent: tangent && of(tangent, 4), color: color && of(color, 4), fade: fade && of(fade, 1), rest: rest.map(r => ({ ...r, array: of(r.array, r.size) })),
    targets: targets.map(t => Object.fromEntries(Object.entries(t).map(([k, d]) => [k, of(d, 3)]))) };
}

/** A part without the vertices that none of its triangles uses. Some programs write one list for all parts. */
function compact(part: Part): Part {
  const from = Uint32Array.from(new Set(part.index)).sort();
  if (from.length === part.position.length / 3) return part;
  const to = new Map(Array.from(from, (v, i) => [v, i]));
  return gather(part, from, part.index.map(v => to.get(v)!));
}

/** The triangles with the directions that they face. One without an area has none. */
function* faces({ position: p, index }: Part): Generator<[number, Vec3]> {
  for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [index[t] * 3, index[t + 1] * 3, index[t + 2] * 3], u = [0, 1, 2].map(k => p[b + k] - p[a + k]), v = [0, 1, 2].map(k => p[c + k] - p[a + k]);
    const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (Math.hypot(...cross) > 1e-9 * Math.hypot(...u) * Math.hypot(...v)) yield [t, normalize(cross)];
  }
}

/** The triangles whose corners all have normals along them or away from them, so that they are lit as if they lay there.
 *  Some programs leave the sides of what they push out with the normals that the top had. */
function misled(part: Part): Map<number, Vec3> {
  const { normal: n, index } = part;
  return new Map([...faces(part)].filter(([t, to]) => [0, 1, 2].every(c => { const i = index[t + c] * 3; return to[0] * n[i] + to[1] * n[i + 1] + to[2] * n[i + 2] < 0.17; })));
}

/** Gives these triangles corners of their own with normals that fit: between those of neighbours that bend a little, and
 *  across an edge each its own. Two triangles that lie in one plane count once, so that a square's corners are all alike. */
function mend(part: Part, wrong: Map<number, Vec3>): Part {
  const { position: p } = part, index = part.index.slice(), place = (v: number) => `${p[v * 3]} ${p[v * 3 + 1]} ${p[v * 3 + 2]}`, along = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], around = new Map<string, Vec3[]>();
  for (const [t, to] of wrong) for (let c = 0; c < 3; c++) {
    const at = place(index[t + c]), list = around.get(at);
    if (!list) around.set(at, [to]);
    else if (!list.some(o => along(o, to) > 0.9999)) list.push(to);
  }
  const from: number[] = Array.from({ length: p.length / 3 }, (_, i) => i), normals: number[] = [...part.normal], made = new Map<string, number>();
  for (const [t, to] of wrong) for (let c = 0; c < 3; c++) {
    const v = index[t + c], sum: Vec3 = [0, 0, 0];
    for (const o of around.get(place(v))!) if (along(o, to) > 0.8) for (let k = 0; k < 3; k++) sum[k] += o[k];
    const n = normalize(sum), key = v + "/" + n.map(x => x.toFixed(3));
    if (!made.has(key)) { made.set(key, from.push(v) - 1); normals.push(...n); }
    index[t + c] = made.get(key)!;
  }
  return compact(gather(part, Uint32Array.from(from), index, Float32Array.from(normals)));
}

/** The material's numbers that are others in the file. */
function lookOf(part: Part, theirs: Part, news: News, unsure: boolean, warnings: string[]): Partial<Look> | undefined {
  if (theirs.material < 0) return;
  const a = part.look, b = theirs.look, out: Partial<Look> = {}, near = (x: number, y: number) => Math.abs(x - y) < 1e-3;
  if (news.has("color")) out.textured = !!news.get("color");
  if (news.has("shine")) out.shineTextured = !!news.get("shine");
  // They go with the pictures: without the one for its colour, a white material is white.
  if (unsure) return news.size ? out : undefined;
  if (!near(a.alpha, b.alpha)) warnings.push(`${part.name} lets another amount of light through in the file. That is not taken over yet.`);
  if (!a.color.every((v, i) => near(v, b.color[i]))) out.color = b.color;
  if (!near(a.roughness, b.roughness)) out.roughness = b.roughness;
  if (!near(a.metalness, b.metalness)) out.metalness = b.metalness;
  if (!a.emissive.every((v, i) => near(v, b.emissive[i]))) out.emissive = b.emissive;
  if (!near(a.glow, b.glow) && b.emissive.some(v => v > 0)) out.glow = b.glow;
  return Object.keys(out).length || news.size ? out : undefined;
}
