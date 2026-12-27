// The editor's paint as colours that every program shows.
//
// Paint takes the hue of a picture away and leaves its light and dark, so the grain of the wood still shows. A file has no
// word for that: a colour is multiplied with the picture there, and red paint on a green one comes out nearly black. So the
// paint goes into the picture itself, if each place of the surface has a place of its own there. A picture that is only a
// palette, where many places share one colour, is left out, and the colours go on the corners. Each way is compared with what
// is to be seen, all over the surface, and the closest one is taken. A part that none of them is close enough for is named.
import { isDeepStrictEqual } from "node:util";
import { GlbWriter, readAccessor, readFloats, readGLB, type Glb, type GltfMaterial, type GltfPrimitive } from "../asset/glb.ts";
import { toLinear, type Model, type Part } from "../asset/model.ts";
import { pictureIn, putPicture, type Picture } from "../asset/pictures.ts";

/** Paint makes a light spot at most this much lighter than itself. */
const TOP = 1.6;
/** A little light for every place of a picture, about that of #030303, which nobody sees. A black tyre has no light and dark
 *  to keep, and with it the paint comes out as it is there, and not times nothing. */
const FAINT = 0.001;
/** How far a colour may be off, of 255. More than that is seen, and `SHARE` of a surface may have it. Of what has more, only
 *  more than `MUCH` is worth a word. */
const APART = 12, SHARE = 0.02, MUCH = 0.1;
/** A picture is not painted when the surface covers it more often than this. */
const REPEATS = 64;

interface Pixels { width: number; height: number; data: Uint8Array; opaque: boolean }
/** A primitive with a picture. For each corner three numbers of what tints the picture, and three of the paint over it. */
interface Use { prim: GltfPrimitive; part: Part; own: GltfMaterial; index: Uint32Array; at: Float32Array; uv: Float32Array; coat: Float32Array; alpha?: Float32Array; gain: number }
/** What a use gets: a picture with the paint in it, or a colour for each corner and no picture. `off`: on how much of its
 *  surface that shows. */
interface Dress { picture?: Uint8Array; corners?: Map<Use, Float32Array>; off: Map<Use, number> }
/** Those that a dress does not suit. */
const bad = (uses: Use[], dress?: Dress) => uses.filter(u => !dress || dress.off.get(u)! > SHARE);

const light = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const STEPS = 65535, toByte = Uint8Array.from({ length: STEPS + 1 }, (_, i) => { const v = i / STEPS; return Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)); });
const byte = (v: number) => toByte[v >= 1 ? STEPS : v > 0 ? Math.round(v * STEPS) : 0];

/** Gives the file of a model its paint so that every program shows it. `left`: what it could not be done for, and why. */
export async function plainColours(file: Uint8Array, model: Model): Promise<{ bytes: Uint8Array; left: string[] }> {
  const coats = model.parts.filter(p => p.paint && p.look.textured);
  if (!coats.length) return { bytes: file, left: [] };
  const glb = readGLB(file), w = new GlbWriter(glb), { json } = w, left: string[] = [], prims = (json.meshes ?? []).flatMap(m => m.primitives);
  const over = new Map(coats.map(p => [json.meshes![json.nodes![p.node].mesh!].primitives[p.primitive], p] as const));
  const keep = (some: GltfPrimitive[], why: string) => { for (const n of new Set(some.map(p => over.get(p)!.name))) left.push(`${n}: ${why}. Other programs show its new colour as a tint of the picture`); };
  // Materials that use one picture in the same way get one new picture together, or a file would have a copy for each. Parts
  // without paint are not in it: they keep their picture, their material and their vertex colours.
  const groups: { picture: Picture; wear: GltfPrimitive[] }[] = [], use = ({ info, sampler }: Picture) => ({ ...info, index: 0, sampler });
  for (const material of new Set([...over.keys()].map(p => p.material))) {
    const wear = [...over.keys()].filter(p => p.material === material), picture = pictureIn(glb, material ?? -1);
    // Without a picture the colours of the corners say it all.
    if (!picture) continue;
    if (typeof picture === "string") { keep(wear, `its picture ${picture}`); continue; }
    const group = groups.find(g => g.picture.bytes === picture.bytes && isDeepStrictEqual(use(g.picture), use(picture)));
    if (group) group.wear.push(...wear); else groups.push({ picture, wear });
  }
  for (const { picture, wear } of groups) {
    const seen = await decode(picture.bytes);
    if (!seen) { keep(wear, "its picture can't be read"); continue; }
    const uses = wear.map(p => useOf(glb, json.materials![p.material!], picture, p, over.get(p)!)), some = uses.filter(u => u !== undefined);
    keep(wear.filter((_, i) => !uses[i]), "its places on the picture can't be read");
    if (!some.length) continue;
    // Planks that differ only in their size are measured together, or each would get a picture of its own.
    for (const u of some) if (!u.gain) lighten(some.filter(o => isDeepStrictEqual([o.uv, o.index], [u.uv, u.index])), picture, seen);
    const dressed = new Map<Use, Dress>(), near = inPicture(some, picture, seen), rest = bad(some, near);
    for (const u of some) if (!rest.includes(u)) dressed.set(u, near!);
    if (rest.length) {
      const tint = off(rest, picture, seen, (to, u, i, s, o) => { const c = coatAt(u, i, s); shown(to, 0, seen.data, o, [c[0] + c[3], c[1] + c[4], c[2] + c[5], 0, 0, 0], 0, 1, 1); });
      const flat = onCorners(rest, picture, seen), covered = share(rest, (u, i, s) => [3, 4, 5].some(k => mix(u.coat, 6, k, i, s) > 0));
      for (const u of rest) {
        // Without the picture nothing would be clear that is clear in it.
        const solid = seen.opaque || (u.own.alphaMode ?? "OPAQUE") === "OPAQUE";
        // A picture of its own comes before the corners, which lose a fine grain.
        const ways = [near, some.length > 1 ? inPicture([u], picture, seen) : undefined, solid ? flat : undefined].filter(d => d !== undefined);
        const best = Math.min(...ways.map(d => d.off.get(u)!)), way = best < tint.get(u)! ? ways.find(d => d.off.get(u)! < best + 0.01) : undefined, far = way?.off.get(u) ?? tint.get(u)!;
        if (way) dressed.set(u, way);
        // As a tint all of the paint can be lost, however little it is, such as the snow on a tall tower.
        if (far > MUCH * (way ? 1 : covered.get(u)!)) left.push(`${u.part.name}: its picture repeats, or is too coarse for the paint. In other programs about ${Math.ceil(far * 100)} % of it has another colour than here`);
      }
    }
    for (const dress of new Set(dressed.values())) {
      const made = dress.picture && await encode(dress.picture, seen, picture.type), image = made && w.addPicture(made.bytes, made.type), theirs = [...dressed.keys()].filter(u => dressed.get(u) === dress);
      for (const material of new Set(theirs.map(u => u.prim.material!))) {
        // A new material, unless nothing else has this one.
        const same = theirs.filter(u => u.prim.material === material), whole = same.length === prims.filter(p => p.material === material).length, own = json.materials![material], m = whole ? own : structuredClone(own), pbr = m.pbrMetallicRoughness!;
        pbr.baseColorFactor = [1, 1, 1, pbr.baseColorFactor?.[3] ?? 1];
        if (made) putPicture(json, m, image!, made.type); else delete pbr.baseColorTexture;
        if (!whole) json.materials!.push(m);
        for (const u of same) {
          const { attributes } = u.prim, corners = dress.corners?.get(u), count = u.coat.length / 6;
          delete attributes.COLOR_0;
          if (corners || u.alpha) attributes.COLOR_0 = w.add(Float32Array.from({ length: count * 4 }, (_, i) => i % 4 === 3 ? u.alpha?.[i >> 2] ?? 1 : corners ? corners[(i >> 2) * 3 + i % 4] : 1), "VEC4", { target: 34962 });
          if (!whole) u.prim.material = json.materials!.length - 1;
        }
      }
    }
  }
  return { bytes: w.finish(), left };
}

/** The colours of a picture as glTF means them: a profile in the file does not count. */
async function decode(bytes: Uint8Array): Promise<Pixels | undefined> {
  const { default: sharp } = await import("sharp");
  try {
    const { data, info: { width, height } } = await sharp(bytes, { ignoreIcc: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let opaque = true;
    for (let i = 3; i < data.length && opaque; i += 4) opaque = data[i] === 255;
    return { width, height, data, opaque };
  } catch { return undefined; }
}
async function encode(data: Uint8Array, { width, height, opaque }: Pixels, type: string): Promise<{ bytes: Uint8Array; type: string }> {
  const { default: sharp } = await import("sharp"), all = sharp(data, { raw: { width, height, channels: 4 } }), raw = opaque ? all.removeAlpha() : all;
  const made = type === "image/jpeg" ? raw.jpeg({ quality: 92, chromaSubsampling: "4:4:4" }) : type === "image/webp" ? raw.webp({ quality: 92, smartSubsample: true }) : type === "image/avif" ? raw.avif({ quality: 80, chromaSubsampling: "4:4:4" }) : raw.png();
  return { bytes: new Uint8Array(await made.toBuffer()), type: ["image/jpeg", "image/webp", "image/avif"].includes(type) ? type : "image/png" };
}

/** Undefined: it can't be told which places of the picture are on it. */
function useOf(glb: Glb, own: GltfMaterial, { info }: Picture, prim: GltfPrimitive, part: Part): Use | undefined {
  const { attributes: a, extensions } = prim, over = part.paint!, shift = info.extensions?.KHR_texture_transform, places = a[`TEXCOORD_${shift?.texCoord ?? info.texCoord ?? 0}`];
  if ((prim.mode ?? 4) !== 4 || extensions?.KHR_draco_mesh_compression || places === undefined) return;
  try {
    const at = readFloats(glb, a.POSITION).array, count = at.length / 3, uv = readFloats(glb, places).array.slice(), index = prim.indices === undefined ? Uint32Array.from({ length: count }, (_, i) => i) : new Uint32Array(readAccessor(glb, prim.indices).array);
    const { offset: [ox, oy] = [0, 0], scale: [sx, sy] = [1, 1], rotation = 0 } = shift ?? {}, c = Math.cos(rotation), s = Math.sin(rotation);
    for (let i = 0; i < uv.length; i += 2) { const x = uv[i] * sx, y = uv[i + 1] * sy; uv[i] = c * x + s * y + ox; uv[i + 1] = c * y - s * x + oy; }
    const color = a.COLOR_0 === undefined ? undefined : readFloats(glb, a.COLOR_0), base = own.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1];
    const coat = new Float32Array(count * 6), alpha = color?.size === 4 ? Float32Array.from({ length: count }, (_, i) => color.array[i * 4 + 3]) : undefined;
    for (let i = 0; i < count; i++) for (let k = 0; k < 3; k++) {
      const all = color ? color.array[i * color.size + k] : 1, share = Math.min(all, over[i * 3 + k]);
      coat[i * 6 + k] = base[k] * (all - share); coat[i * 6 + 3 + k] = base[k] * share;
    }
    return { prim, part, own, index, at, uv, coat, ...(alpha?.some(v => v < 1) ? { alpha } : {}), gain: 0 };
  } catch { return undefined; }
}

/** Finds what takes the picture's light to 1 where the paint is, on average over the surfaces. The corners say little of
 *  that: a box has all of its own on the frame of its picture. */
function lighten(uses: Use[], { sampler }: Picture, seen: Pixels) {
  let texel = texels(sampler, seen), lights = new Float64Array(100001), want = 0, have = 0;
  share(uses, (u, i, s, area) => {
    const c = coatAt(u, i, s), paint = light(c[3], c[4], c[5]), { alphaMode, alphaCutoff = 0.5, pbrMetallicRoughness: pbr } = u.own;
    if (!paint) return;
    const o = texel(Math.floor(mix(u.uv, 2, 0, i, s) * seen.width), Math.floor(mix(u.uv, 2, 1, i, s) * seen.height)) * 4, solid = (pbr?.baseColorFactor?.[3] ?? 1) * (u.alpha ? mix(u.alpha, 1, 0, i, s) : 1) * seen.data[o + 3] / 255;
    const part = area * paint / (paint + light(c[0], c[1], c[2])) * (alphaMode === "MASK" ? +(solid >= alphaCutoff) : alphaMode === "BLEND" ? solid : 1), l = Math.round(1e5 * light(toLinear[seen.data[o]], toLinear[seen.data[o + 1]], toLinear[seen.data[o + 2]]));
    lights[l] += part; want += part; have += part * (FAINT + l / 1e5);
  });
  // What is cut off at the top counts as little as it shows, or a few white spots would make the paint dark. The lightest
  // first: the rest has to make up for what they lose.
  let gain = want / have;
  for (let l = 1e5, x; (x = FAINT + l / 1e5) * gain > TOP; l--) gain = (want -= TOP * lights[l]) / (have -= x * lights[l]);
  for (const u of uses) u.gain = gain || 4;
}

/** The number of a pixel, with the picture repeated as its sampler says. */
function texels({ wrapS = 10497, wrapT = 10497 }: Record<string, number>, { width, height }: Pixels) {
  const wrap = (v: number, size: number, how: number) => {
    if (how === 33071) return Math.min(size - 1, Math.max(0, v));
    const at = (v % size + size) % size;
    return how === 33648 && Math.floor(v / size) & 1 ? size - 1 - at : at;
  };
  return (x: number, y: number) => wrap(y, height, wrapT) * width + wrap(x, width, wrapS);
}

/** What is to be seen: the tint times the picture, and the paint times how light that is there. */
function shown(out: Uint8Array | number[], o: number, pic: Uint8Array, p: number, coat: ArrayLike<number>, c: number, unit: number, gain: number) {
  const [x, y, z] = [toLinear[pic[p]], toLinear[pic[p + 1]], toLinear[pic[p + 2]]], lit = Math.min(TOP, (FAINT + light(x, y, z)) * gain);
  out[o] = byte((coat[c] * x + coat[c + 3] * lit) / unit); out[o + 1] = byte((coat[c + 1] * y + coat[c + 4] * lit) / unit); out[o + 2] = byte((coat[c + 2] * z + coat[c + 5] * lit) / unit);
}

/** Places on a triangle, evenly spread: the share that each has of the corners. All are inside: on the corners themselves,
 *  colours for the corners are always right, also where all between them is wrong. Each triangle takes the next ones, or
 *  all tiles of a floor would be looked at in the same few places. */
const SPOTS = Array.from({ length: 12289 }, (_, i) => { const a = Math.sqrt((i + 0.5) * 0.754878 % 1), b = (i + 0.5) * 0.56984 % 1; return [1 - a, a * (1 - b), a * b]; });
const mix = (a: Float32Array, size: number, k: number, i: number[], s: number[]) => s[0] * a[i[0] * size + k] + s[1] * a[i[1] * size + k] + s[2] * a[i[2] * size + k];
const coatAt = (u: Use, i: number[], s: number[]) => [0, 1, 2, 3, 4, 5].map(k => mix(u.coat, 6, k, i, s));
/** On how much of each surface something is so. */
function share(uses: Use[], is: (u: Use, i: number[], s: number[], area: number) => boolean | void): Map<Use, number> {
  return new Map(uses.map(u => {
    // The two triangles of a wall have as many as a fine mesh, or a few pixels would speak for all of its bricks.
    const { index, at } = u, some = Math.max(7, Math.ceil(12000 / index.length));
    let all = 0, so = 0, next = 0;
    for (let t = 0; t < index.length; t += 3) {
      const i = [index[t], index[t + 1], index[t + 2]], [p, q, r] = [0, 1, 2].map(k => [at[i[1] * 3 + k] - at[i[0] * 3 + k], at[i[2] * 3 + k] - at[i[0] * 3 + k]]);
      const area = Math.sqrt((q[0] * r[1] - r[0] * q[1]) ** 2 + (r[0] * p[1] - p[0] * r[1]) ** 2 + (p[0] * q[1] - q[0] * p[1]) ** 2);
      all += area * some;
      for (let n = 0; n < some; n++) if (is(u, i, SPOTS[next++ % SPOTS.length], area)) so += area;
    }
    return [u, all ? so / all : 0];
  }));
}
/** On how much of each surface another colour than the one that it is to have can be seen. `is` writes the colour that a
 *  place would get. */
function off(uses: Use[], { sampler }: Picture, seen: Pixels, is: (out: number[], u: Use, i: number[], s: number[], texel: number) => void): Map<Use, number> {
  const texel = texels(sampler, seen), want = [0, 0, 0], got = [0, 0, 0];
  return share(uses, (u, i, s) => {
    const o = texel(Math.floor(mix(u.uv, 2, 0, i, s) * seen.width), Math.floor(mix(u.uv, 2, 1, i, s) * seen.height)) * 4;
    shown(want, 0, seen.data, o, coatAt(u, i, s), 0, 1, u.gain);
    is(got, u, i, s, o);
    return Math.abs(got[0] - want[0]) > APART || Math.abs(got[1] - want[1]) > APART || Math.abs(got[2] - want[2]) > APART;
  });
}

/** A colour for each corner instead of the picture. */
function onCorners(uses: Use[], picture: Picture, seen: Pixels): Dress {
  const texel = texels(picture.sampler, seen), corners = new Map(uses.map(u => {
    const { uv, coat, gain } = u, count = coat.length / 6, out = new Float32Array(count * 3), c = [0, 0, 0];
    for (let i = 0; i < count; i++) {
      shown(c, 0, seen.data, texel(Math.floor(uv[i * 2] * seen.width), Math.floor(uv[i * 2 + 1] * seen.height)) * 4, coat, i * 6, 1, gain);
      for (let k = 0; k < 3; k++) out[i * 3 + k] = toLinear[c[k]];
    }
    return [u, out];
  }));
  return { corners, off: off(uses, picture, seen, (to, u, i, s) => { for (let k = 0; k < 3; k++) to[k] = byte(mix(corners.get(u)!, 3, k, i, s)); }) };
}

/** The picture with the paint of all these on it. Undefined: they go round and round on it. */
function inPicture(uses: Use[], picture: Picture, seen: Pixels): Dress | undefined {
  const { width: W, height: H, data } = seen, size = W * H, out = new Uint8Array(data), [first] = uses, one = first.coat.subarray(first.index[0] * 6, first.index[0] * 6 + 6);
  const made = (): Dress => ({ picture: out, off: off(uses, picture, seen, (to, _u, _i, _s, o) => { to[0] = out[o]; to[1] = out[o + 1]; to[2] = out[o + 2]; }) });
  // One paint all over needs no places, unless some parts are on a much lighter side of the picture than others. Vertices that
  // a part has in its list and not in its faces are another part's.
  if (uses.every(u => u.index.every(i => one.every((v, k) => v === u.coat[i * 6 + k])))) {
    for (let o = 0; o < out.length; o += 4) shown(out, o, data, o, one, 0, 1, first.gain);
    if (uses.every(u => u.gain === first.gain)) return { picture: out, off: new Map(uses.map(u => [u, 0])) };
    const dress = made();
    if (!bad(uses, dress).length) return dress;
    out.set(data);
  }
  let turns = 0;
  for (const { uv, index } of uses) for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [index[t] * 2, index[t + 1] * 2, index[t + 2] * 2];
    turns += Math.abs((uv[b] - uv[a]) * (uv[c + 1] - uv[a + 1]) - (uv[c] - uv[a]) * (uv[b + 1] - uv[a + 1])) / 2;
  }
  if (!(turns < REPEATS)) return;
  // The coat of each pixel, on average when several places share it, and whose it is, from 1. Zero: nobody's.
  const layer = new Uint16Array(size * 6), owner = new Uint16Array(size), many = new Uint8Array(size), texel = texels(picture.sampler, seen);
  const put = (at: number, n: number, i: number[], a: number, b: number, c: number) => {
    const { coat } = uses[n], among = many[at] = Math.min(255, many[at] + 1);
    owner[at] ||= n + 1;
    for (let k = 0; k < 6; k++) {
      const v = a * coat[i[0] * 6 + k] + b * coat[i[1] * 6 + k] + c * coat[i[2] * 6 + k], o = at * 6 + k;
      layer[o] = Math.round(layer[o] + (Math.min(1, Math.max(0, v)) * STEPS - layer[o]) / among);
    }
  };
  for (const [n, { uv, index }] of uses.entries()) for (let t = 0; t < index.length; t += 3) {
    const i = [index[t], index[t + 1], index[t + 2]], [ax, bx, cx] = i.map(v => uv[v * 2] * W - 0.5), [ay, by, cy] = i.map(v => uv[v * 2 + 1] * H - 0.5), d = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (!d) continue;
    // Row by row, the pixels whose middle is inside: each share is a straight line along a row.
    const sb = (cy - ay) / d, sc = (ay - by) / d, sa = -sb - sc;
    for (let y = Math.ceil(Math.min(ay, by, cy)), last = Math.floor(Math.max(ay, by, cy)); y <= last; y++) {
      const b0 = (-ax * (cy - ay) - (cx - ax) * (y - ay)) / d, c0 = ((bx - ax) * (y - ay) + ax * (by - ay)) / d, a0 = 1 - b0 - c0;
      let from = Math.min(ax, bx, cx), to = Math.max(ax, bx, cx);
      for (const [v, s] of [[a0, sa], [b0, sb], [c0, sc]]) if (s > 0) from = Math.max(from, -v / s); else if (s < 0) to = Math.min(to, -v / s); else if (v < 0) to = -Infinity;
      for (let x = Math.ceil(from - 1e-6); x <= to + 1e-6; x++) put(texel(x, y), n, i, a0 + sa * x, b0 + sb * x, c0 + sc * x);
    }
  }
  // What is too small to have the middle of a pixel in it has its corners, where no other triangle has the pixel. A corner on
  // the edge of a picture that repeats is on the pixel of the other edge, and one between two islands on the next one's.
  for (const [n, { uv, index }] of uses.entries()) for (let t = 0; t < index.length; t++) {
    const at = texel(Math.floor(uv[index[t] * 2] * W), Math.floor(uv[index[t] * 2 + 1] * H));
    if (!owner[at]) put(at, n, [index[t], 0, 0], 1, 0, 0);
  }
  // The pixels between get the coat of the nearest one, or the old colour would show at the seams and from afar.
  const queue = new Uint32Array(size);
  let end = 0;
  for (let i = 0; i < size; i++) if (owner[i]) queue[end++] = i;
  for (let i = 0; i < end; i++) {
    const at = queue[i], x = at % W, y = at / W | 0;
    for (const next of [y * W + (x + 1) % W, y * W + (x + W - 1) % W, (y + 1) % H * W + x, (y + H - 1) % H * W + x]) if (!owner[next]) {
      owner[next] = owner[at]; queue[end++] = next;
      for (let k = 0; k < 6; k++) layer[next * 6 + k] = layer[at * 6 + k];
    }
  }
  for (let i = 0, o = 0; i < size; i++, o += 4) if (owner[i]) shown(out, o, data, o, layer, i * 6, STEPS, uses[owner[i] - 1].gain);
  return made();
}
