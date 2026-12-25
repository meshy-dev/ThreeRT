// The editor's paint as colours that every program shows.
//
// Paint takes the hue of a picture away and leaves its light and dark, so the grain of the wood still shows. How far it
// covers the picture is in an attribute of its own (FADE), which no other program reads: there the two are multiplied,
// and red paint on a green picture comes out nearly black. Here the paint goes into the picture itself, if each place of
// the surface has a place of its own there. A picture that is only a palette, where many places share one colour, is left
// out, and the colours go on the corners. Each way is compared with what is to be seen, all over the surface, and the closest
// one is taken. A part that none of them is close enough for is named.
import { GlbWriter, readAccessor, readFloats, readGLB, type Glb, type GltfMaterial, type GltfPrimitive } from "../asset/glb.ts";
import { FADE, toLinear } from "../asset/model.ts";
import { Given, pictureIn, putPicture, type Picture } from "../asset/pictures.ts";

/** Paint makes a light spot at most this much lighter than itself, as the live edit does. */
const TOP = 1.6;
/** How far a colour may be off, of 255. More than that is seen, and `SHARE` of a surface may have it. Of what has more, only
 *  more than `MUCH` is worth a word. */
const APART = 12, SHARE = 0.02, MUCH = 0.1;
/** A picture is not painted when the surface covers it more often than this. */
const REPEATS = 64;

interface Pixels { width: number; height: number; data: Uint8Array; opaque: boolean }
/** A primitive with a picture. Three numbers a corner for `paint`, which has the material's colour in it, and one for `fade`. */
interface Use { name: string; prim: GltfPrimitive; index: ArrayLike<number>; at: Float32Array; uv: Float32Array; paint: Float32Array; fade: Float32Array; alpha?: Float32Array; painted: boolean; gain: number }
/** What a use gets: a picture with the paint in it, or a colour for each corner and no picture. `off`: on how much of its
 *  surface that shows. */
interface Dress { picture?: Uint8Array; corners?: Map<Use, Float32Array>; off: Map<Use, number> }

const light = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const STEPS = 65535, toByte = Uint8Array.from({ length: STEPS + 1 }, (_, i) => { const v = i / STEPS; return Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)); });
const byte = (v: number) => toByte[v >= 1 ? STEPS : v > 0 ? Math.round(v * STEPS) : 0];

/** Writes the paint of an exported file so that every program shows it. `left`: what it could not be done for, and why. */
export async function plainColours(file: Uint8Array): Promise<{ bytes: Uint8Array; left: string[] }> {
  const glb = readGLB(file), w = new GlbWriter(glb), { json } = w, left: string[] = [], given = new Given(), pixels = new Map<Uint8Array, Promise<Pixels | undefined>>();
  const prims = (json.meshes ?? []).flatMap((mesh, i) => mesh.primitives.map(prim => ({ prim, name: json.nodes?.find(n => n.mesh === i)?.name || mesh.name || "Part" })));
  for (const material of new Set(prims.filter(({ prim }) => prim.attributes[FADE] !== undefined).map(({ prim }) => prim.material))) {
    const wear = prims.filter(({ prim }) => prim.material === material), own = json.materials?.[material ?? -1], picture = pictureIn(glb, material ?? -1, "color");
    // Without a picture the colours of the corners say it all.
    if (!own || !picture) { for (const { prim } of wear) delete prim.attributes[FADE]; continue; }
    const painted = wear.filter(({ prim }) => prim.attributes[FADE] !== undefined), keep = (why: string) => { for (const n of new Set(painted.map(p => p.name))) left.push(`${n}: ${why}. Other programs show its new colour as a tint of the picture`); };
    if (typeof picture === "string") { keep(`its picture ${picture}`); continue; }
    if (!pixels.has(picture.bytes)) pixels.set(picture.bytes, decode(picture.bytes));
    const seen = await pixels.get(picture.bytes)!;
    if (!seen) { keep("its picture can't be read"); continue; }
    const uses = wear.map(p => useOf(glb, own, picture, seen, p)), all = uses.filter(u => u !== undefined), mine = all.filter(u => u.painted);
    if (mine.length < painted.length) { keep("its places on the picture can't be read"); continue; }
    const dressed = new Map<Use, Dress>(), put = (some: Use[], dress?: Dress) => { if (!dress || some.some(u => dress.off.get(u)! > SHARE)) return dress; for (const u of some) dressed.set(u, dress); };
    // One picture for all that have it. Else one for those with paint, and the others keep theirs.
    let near = all.length === wear.length ? put(all, inPicture(all, picture, seen)) : undefined;
    if (!dressed.size && mine.length < wear.length) near = put(mine, inPicture(mine, picture, seen));
    if (!dressed.size) {
      const tint = off(mine, picture, seen, (to, u, i, s, o) => { shown(to, 0, seen.data, o, mix(u.paint, 3, 0, i, s), mix(u.paint, 3, 1, i, s), mix(u.paint, 3, 2, i, s), 0, 1); });
      // Without the picture nothing would be clear that is clear in it.
      const flat = (own.alphaMode ?? "OPAQUE") === "OPAQUE" || seen.opaque ? onCorners(mine, picture, seen) : undefined;
      for (const u of mine) {
        const ways = [near, flat, mine.length > 1 ? inPicture([u], picture, seen) : undefined].filter(d => d !== undefined), best = Math.min(...ways.map(d => d.off.get(u)!)), way = best < tint.get(u)! ? ways.find(d => d.off.get(u)! < best + 0.01) : undefined, far = way?.off.get(u) ?? tint.get(u)!;
        if (way) dressed.set(u, way);
        if (far > MUCH) left.push(`${u.name}: its picture repeats, or is too coarse for the paint. In other programs about ${Math.round(far * 100)} % of it has another colour than here`);
      }
    }
    // One new material for each way, unless nothing else has this one.
    for (const dress of new Set(dressed.values())) {
      const some = [...dressed].flatMap(([u, d]) => d === dress ? [u] : []), whole = some.length === wear.length, m = whole ? own : structuredClone(own), pbr = m.pbrMetallicRoughness!;
      pbr.baseColorFactor = [1, 1, 1, pbr.baseColorFactor?.[3] ?? 1];
      putPicture(w, m, "color", dress.picture && { ...picture, ...await encode(dress.picture, seen, picture.type) }, given);
      if (!whole) json.materials!.push(m);
      for (const u of some) {
        const { attributes } = u.prim, corners = dress.corners?.get(u), count = u.fade.length;
        delete attributes[FADE]; delete attributes.COLOR_0;
        if (corners || u.alpha) attributes.COLOR_0 = w.add(Float32Array.from({ length: count * 4 }, (_, i) => i % 4 === 3 ? u.alpha?.[i >> 2] ?? 1 : corners ? corners[(i >> 2) * 3 + i % 4] : 1), "VEC4", { target: 34962 });
        if (!whole) u.prim.material = json.materials!.length - 1;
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
function useOf(glb: Glb, own: GltfMaterial, { info, sampler }: Picture, seen: Pixels, { prim, name }: { prim: GltfPrimitive; name: string }): Use | undefined {
  const { attributes: a, extensions } = prim, shift = info.extensions?.KHR_texture_transform, places = a[`TEXCOORD_${shift?.texCoord ?? info.texCoord ?? 0}`];
  if ((prim.mode ?? 4) !== 4 || extensions?.KHR_draco_mesh_compression || places === undefined || shift?.rotation) return;
  try {
    const at = readFloats(glb, a.POSITION).array, count = at.length / 3, uv = readFloats(glb, places).array.slice(), index = prim.indices === undefined ? Uint32Array.from({ length: count }, (_, i) => i) : readAccessor(glb, prim.indices).array;
    for (let i = 0; i < uv.length; i++) uv[i] = uv[i] * (shift?.scale?.[i & 1] ?? 1) + (shift?.offset?.[i & 1] ?? 0);
    const color = a.COLOR_0 === undefined ? undefined : readFloats(glb, a.COLOR_0), base = own.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1], painted = a[FADE] !== undefined;
    const paint = Float32Array.from({ length: count * 3 }, (_, i) => base[i % 3] * (color ? color.array[(i / 3 | 0) * color.size + i % 3] : 1)), fade = painted ? readFloats(glb, a[FADE]).array.map(v => Math.min(1, Math.max(0, v))) : new Float32Array(count);
    const alpha = color?.size === 4 ? Float32Array.from({ length: count }, (_, i) => color.array[i * 4 + 3]) : undefined;
    const use: Use = { name, prim, index, at, uv, paint, fade, ...(alpha?.some(v => v < 1) ? { alpha } : {}), painted, gain: 1 }, texel = texels(sampler, seen);
    // What takes the picture's light to 1 where the paint is, on average.
    let sum = 0, weight = 0;
    for (let i = 0, step = Math.max(1, Math.floor(count / 4000)); i < count; i += step) if (fade[i] > 0) {
      const o = texel(Math.floor(uv[i * 2] * seen.width), Math.floor(uv[i * 2 + 1] * seen.height)) * 4, share = fade[i] * seen.data[o + 3] / 255;
      sum += share * light(toLinear[seen.data[o]], toLinear[seen.data[o + 1]], toLinear[seen.data[o + 2]]);
      weight += share;
    }
    use.gain = 1 / Math.min(1, Math.max(0.02, weight ? sum / weight : 0.25));
    return use;
  } catch { return undefined; }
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

/** What the live edit shows: the paint times the picture, whose hue gives way as far as `fade` says. */
function shown(out: Uint8Array | number[], o: number, pic: Uint8Array, p: number, r: number, g: number, b: number, fade: number, gain: number) {
  const [x, y, z] = [toLinear[pic[p]], toLinear[pic[p + 1]], toLinear[pic[p + 2]]], lit = fade ? Math.min(TOP, light(x, y, z) * gain) * fade : 0, k = 1 - fade;
  out[o] = byte(r * (x * k + lit)); out[o + 1] = byte(g * (y * k + lit)); out[o + 2] = byte(b * (z * k + lit));
}

/** A place on a triangle has a share of each of its corners. These are the corners, the middles of the sides, and the middle. */
const SPOTS = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5], [1 / 3, 1 / 3, 1 / 3]];
const mix = (a: Float32Array, size: number, k: number, i: number[], s: number[]) => s[0] * a[i[0] * size + k] + s[1] * a[i[1] * size + k] + s[2] * a[i[2] * size + k];
/** On how much of each surface another colour than the one that it is to have can be seen. `is` writes the colour that a
 *  place would get. */
function off(uses: Use[], { sampler }: Picture, seen: Pixels, is: (out: number[], u: Use, i: number[], s: number[], texel: number) => void): Map<Use, number> {
  const texel = texels(sampler, seen), want = [0, 0, 0], got = [0, 0, 0];
  return new Map(uses.map(u => {
    const { index, at, uv, paint, fade, gain } = u;
    let all = 0, wrong = 0;
    for (let t = 0; t < index.length; t += 3) {
      const i = [index[t], index[t + 1], index[t + 2]], [p, q, r] = [0, 1, 2].map(k => [at[i[1] * 3 + k] - at[i[0] * 3 + k], at[i[2] * 3 + k] - at[i[0] * 3 + k]]);
      const area = Math.sqrt((q[0] * r[1] - r[0] * q[1]) ** 2 + (r[0] * p[1] - p[0] * r[1]) ** 2 + (p[0] * q[1] - q[0] * p[1]) ** 2);
      all += area * SPOTS.length;
      for (const s of SPOTS) {
        const o = texel(Math.floor(mix(uv, 2, 0, i, s) * seen.width), Math.floor(mix(uv, 2, 1, i, s) * seen.height)) * 4;
        shown(want, 0, seen.data, o, mix(paint, 3, 0, i, s), mix(paint, 3, 1, i, s), mix(paint, 3, 2, i, s), mix(fade, 1, 0, i, s), gain);
        is(got, u, i, s, o);
        if (Math.abs(got[0] - want[0]) > APART || Math.abs(got[1] - want[1]) > APART || Math.abs(got[2] - want[2]) > APART) wrong += area;
      }
    }
    return [u, all ? wrong / all : 0];
  }));
}

/** A colour for each corner instead of the picture. */
function onCorners(uses: Use[], picture: Picture, seen: Pixels): Dress {
  const texel = texels(picture.sampler, seen), corners = new Map(uses.map(u => {
    const { uv, paint, fade, gain } = u, out = new Float32Array(paint.length), c = [0, 0, 0];
    for (let i = 0; i < fade.length; i++) {
      shown(c, 0, seen.data, texel(Math.floor(uv[i * 2] * seen.width), Math.floor(uv[i * 2 + 1] * seen.height)) * 4, paint[i * 3], paint[i * 3 + 1], paint[i * 3 + 2], fade[i], gain);
      for (let k = 0; k < 3; k++) out[i * 3 + k] = toLinear[c[k]];
    }
    return [u, out];
  }));
  return { corners, off: off(uses, picture, seen, (to, u, i, s) => { for (let k = 0; k < 3; k++) to[k] = byte(mix(corners.get(u)!, 3, k, i, s)); }) };
}

/** The picture with the paint of all these on it. Undefined: they go round and round on it. */
function inPicture(uses: Use[], picture: Picture, seen: Pixels): Dress | undefined {
  const { width: W, height: H, data } = seen, size = W * H, out = new Uint8Array(data), [first] = uses;
  // One paint all over needs no places.
  if (uses.every(u => u.gain === first.gain && u.fade.every(v => v === first.fade[0]) && u.paint.every((v, i) => v === first.paint[i % 3]))) {
    for (let o = 0; o < out.length; o += 4) shown(out, o, data, o, first.paint[0], first.paint[1], first.paint[2], first.fade[0], first.gain);
    return { picture: out, off: new Map(uses.map(u => [u, 0])) };
  }
  let turns = 0;
  for (const { uv, index } of uses) for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [index[t] * 2, index[t + 1] * 2, index[t + 2] * 2];
    turns += Math.abs((uv[b] - uv[a]) * (uv[c + 1] - uv[a + 1]) - (uv[c] - uv[a]) * (uv[b + 1] - uv[a + 1])) / 2;
  }
  if (!(turns < REPEATS)) return;
  // The paint of each pixel, on average when several places share it, and whose it is, from 1. Zero: nobody's.
  const coat = new Uint16Array(size * 4), owner = new Uint16Array(size), many = new Uint8Array(size), texel = texels(picture.sampler, seen);
  const put = (at: number, n: number, i: number[], a: number, b: number, c: number) => {
    const { paint, fade } = uses[n], among = many[at] = Math.min(255, many[at] + 1);
    owner[at] ||= n + 1;
    for (let k = 0; k < 4; k++) {
      const v = k < 3 ? a * paint[i[0] * 3 + k] + b * paint[i[1] * 3 + k] + c * paint[i[2] * 3 + k] : a * fade[i[0]] + b * fade[i[1]] + c * fade[i[2]], o = at * 4 + k;
      coat[o] = Math.round(coat[o] + (Math.min(1, Math.max(0, v)) * STEPS - coat[o]) / among);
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
  // What is too small to have the middle of a pixel in it has its corners.
  for (const [n, { uv, index }] of uses.entries()) for (let t = 0; t < index.length; t++) put(texel(Math.floor(uv[index[t] * 2] * W), Math.floor(uv[index[t] * 2 + 1] * H)), n, [index[t], 0, 0], 1, 0, 0);
  // The pixels between get the paint of the nearest one, or the old colour would show at the seams and from afar.
  const queue = new Uint32Array(size);
  let end = 0;
  for (let i = 0; i < size; i++) if (owner[i]) queue[end++] = i;
  for (let i = 0; i < end; i++) {
    const at = queue[i], x = at % W, y = at / W | 0;
    for (const next of [y * W + (x + 1) % W, y * W + (x + W - 1) % W, (y + 1) % H * W + x, (y + H - 1) % H * W + x]) if (!owner[next]) {
      owner[next] = owner[at]; queue[end++] = next;
      for (let k = 0; k < 4; k++) coat[next * 4 + k] = coat[at * 4 + k];
    }
  }
  for (let i = 0, o = 0; i < size; i++, o += 4) if (owner[i]) shown(out, o, data, o, coat[o] / STEPS, coat[o + 1] / STEPS, coat[o + 2] / STEPS, coat[o + 3] / STEPS, uses[owner[i] - 1].gain);
  return { picture: out, off: off(uses, picture, seen, (to, _u, _i, _s, o) => { to[0] = out[o]; to[1] = out[o + 1]; to[2] = out[o + 2]; }) };
}
