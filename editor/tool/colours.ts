// The editor's paint as colours that every program shows.
//
// Paint takes the hue of a picture away and leaves its light and dark, so the grain of the wood still shows. A file has no
// word for that: a colour is multiplied with the picture there, and red paint on a green one comes out nearly black. So a
// painted part gets a new picture with the paint all over it. Parts with the same paint share one where nobody sees the
// difference. A part whose picture can't be painted is named.
import { isDeepStrictEqual } from "node:util";
import { GlbWriter, readFloats, readGLB, type Glb, type GltfMaterial, type GltfPrimitive } from "../asset/glb.ts";
import { cross, toLinear, turn, type Model, type Part, type Vec3 } from "../asset/model.ts";
import { pictureIn, putPicture, type Picture } from "../asset/pictures.ts";

/** Paint makes a light spot at most this much lighter than itself. */
const TOP = 1.6;
/** A little light for every place of a picture, about that of #030303, which nobody sees. A black tyre has no light and dark
 *  to keep, and with it the paint comes out as it is there, and not times nothing. */
const FAINT = 0.001;

interface Pixels { width: number; height: number; data: Uint8Array; opaque: boolean }
/** A painted part on its picture. */
interface Use {
  prim: GltfPrimitive; part: Part; own: GltfMaterial; picture: Picture; uv: Float32Array;
  /** Three numbers of what tints the picture, and three of the paint over it. */
  coat: Float32Array;
  /** What takes the picture's light to 1 on average. */
  gain: number;
  /** The colours of its corners, where not all are white. The file has them already, and shows them over the picture. */
  color?: Float32Array;
}

const light = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const STEPS = 65535, toByte = Uint8Array.from({ length: STEPS + 1 }, (_, i) => { const v = i / STEPS; return Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)); });
const byte = (v: number) => toByte[v >= 1 ? STEPS : v > 0 ? Math.round(v * STEPS) : 0];

/** Gives the file of a model its paint so that every program shows it. `left`: what it could not be done for, and why. */
export async function plainColours(file: Uint8Array, model: Model): Promise<{ bytes: Uint8Array; left: string[] }> {
  const coats = model.parts.filter(p => p.paint), left = new Set<string>();
  if (!coats.length) return { bytes: file, left: [] };
  const glb = readGLB(file), w = new GlbWriter(glb), { json } = w, prims = json.meshes!.flatMap(m => m.primitives), pictures = new Map<number, Use[]>();
  const keep = ({ name }: Part, why: string) => left.add(`${name}: its ${why}. Other programs show its new colour as a tint of the picture`);
  for (const part of coats) {
    const prim = json.meshes![json.nodes![part.node].mesh!].primitives[part.primitive], picture = pictureIn(glb, prim.material!) as Picture | string;
    if (typeof picture === "string") { keep(part, `picture ${picture}`); continue; }
    const use = useOf(glb, picture, prim, part);
    if (use) pictures.set(picture.image, [...pictures.get(picture.image) ?? [], use]); else keep(part, "places on the picture can't be read");
  }
  for (const uses of pictures.values()) {
    const seen = await decode(uses[0].picture.bytes), dresses: Use[][] = [];
    if (!seen) { for (const { part } of uses) keep(part, "picture can't be read"); continue; }
    for (const u of uses) {
      // Planks that differ only in their size are measured together, or each would get a picture of its own.
      if (!u.gain) measure(uses.filter(o => isDeepStrictEqual(kind(o), kind(u))), seen);
      // A tenth more light is at most 12 of 255, and that is not seen.
      const dress = dresses.find(([d]) => isDeepStrictEqual(d.coat, u.coat) && Math.abs(d.gain / u.gain - 1) < 0.1);
      if (dress) dress.push(u); else dresses.push([u]);
    }
    for (const dress of dresses) {
      const made = await encode(seen, dress[0]), image = w.addPicture(made.bytes, made.type);
      for (const material of new Set(dress.map(u => u.prim.material!))) {
        // A new material, unless nothing else has this one.
        const same = dress.filter(u => u.prim.material === material), whole = same.length === prims.filter(p => p.material === material).length, own = json.materials![material], m = whole ? own : structuredClone(own), pbr = m.pbrMetallicRoughness!;
        pbr.baseColorFactor = [1, 1, 1, pbr.baseColorFactor?.[3] ?? 1];
        putPicture(json, m, image, made.type);
        if (!whole) json.materials!.push(m);
        for (const u of same) {
          if (!u.color) delete u.prim.attributes.COLOR_0;
          if (!whole) u.prim.material = json.materials!.length - 1;
        }
      }
    }
  }
  return { bytes: w.finish(), left: [...left] };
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
/** The picture with a part's coat all over it, as the same kind of file: the tint times the picture, and the paint times how
 *  light that is there. */
async function encode({ data, width, height, opaque }: Pixels, { coat, gain, picture: { type } }: Use): Promise<{ bytes: Uint8Array; type: string }> {
  const { default: sharp } = await import("sharp"), out = new Uint8Array(data);
  for (let o = 0; o < out.length; o += 4) {
    const x = toLinear[data[o]], y = toLinear[data[o + 1]], z = toLinear[data[o + 2]], lit = Math.min(TOP, (FAINT + light(x, y, z)) * gain);
    out[o] = byte(coat[0] * x + coat[3] * lit); out[o + 1] = byte(coat[1] * y + coat[4] * lit); out[o + 2] = byte(coat[2] * z + coat[5] * lit);
  }
  const all = sharp(out, { raw: { width, height, channels: 4 } }), raw = opaque ? all.removeAlpha() : all;
  const made = type === "image/jpeg" ? raw.jpeg({ quality: 92, chromaSubsampling: "4:4:4" }) : type === "image/webp" ? raw.webp({ quality: 92, smartSubsample: true }) : type === "image/avif" ? raw.avif({ quality: 80, chromaSubsampling: "4:4:4" }) : raw.png();
  return { bytes: new Uint8Array(await made.toBuffer()), type: ["image/jpeg", "image/webp", "image/avif"].includes(type) ? type : "image/png" };
}

/** Undefined: it can't be told which places of the picture are on it. */
function useOf(glb: Glb, picture: Picture, prim: GltfPrimitive, part: Part): Use | undefined {
  const { color, look, paint } = part, { info } = picture, shift = info.extensions?.KHR_texture_transform, places = prim.attributes[`TEXCOORD_${shift?.texCoord ?? info.texCoord ?? 0}`];
  if (places === undefined) return;
  const uv = readFloats(glb, places).array, { offset: [ox, oy] = [0, 0], scale: [sx, sy] = [1, 1], rotation = 0 } = shift ?? {}, c = Math.cos(rotation), s = Math.sin(rotation);
  for (let i = 0; i < uv.length; i += 2) { const x = uv[i] * sx, y = uv[i + 1] * sy; uv[i] = c * x + s * y + ox; uv[i + 1] = c * y - s * x + oy; }
  const coat = Float32Array.of(...look.color.map((v, k) => v * (1 - paint![k])), ...look.color.map((v, k) => v * paint![k]));
  // Black gives no light, so there is none to measure. A corner that is nearly white is white, but rounded.
  return { prim, part, own: glb.json.materials![prim.material!], picture, uv, coat, gain: paint!.some(v => v) ? 0 : 1, ...(color?.some(v => v < 0.998) ? { color } : {}) };
}

/** What two parts have alike whose paint sees the same of the picture. */
const kind = ({ own: m, picture, color, uv, part, coat }: Use) => [picture.sampler, m.alphaMode, m.alphaCutoff, m.pbrMetallicRoughness!.baseColorFactor?.[3], color, uv, part.index, coat];
/** Places on a triangle, evenly spread: the share that each has of the corners. All are inside: the corners themselves can
 *  all be on one spot of the picture. Each triangle takes the next ones, or all tiles of a floor would be looked at in the
 *  same few places. */
const SPOTS = Array.from({ length: 12289 }, (_, i) => { const a = Math.sqrt((i + 0.5) * 0.754878 % 1), b = (i + 0.5) * 0.56984 % 1; return [1 - a, a * (1 - b), a * b]; });
/** Finds the gain for all of these. The corners say little of that: a box has all of its own on the frame of its picture. */
function measure(uses: Use[], seen: Pixels) {
  const lights = new Float64Array(100001), { data, width, height } = seen;
  let want = 0, have = 0;
  for (const { uv, color, own: { alphaMode, alphaCutoff = 0.5, pbrMetallicRoughness: pbr }, picture: { sampler }, part: { index, position: at, toAsset } } of uses) {
    // The two triangles of a wall have as many as a fine mesh, or a few pixels would speak for all of its bricks.
    const some = Math.max(7, Math.ceil(12000 / index.length)), texel = texels(sampler, seen);
    for (let t = 0, next = 0; t < index.length; t += 3) {
      // As large as its node makes it: a wall is often a cube that only its node makes wide and thin.
      const i = [index[t], index[t + 1], index[t + 2]], [p, q] = [1, 2].map(n => turn(toAsset, [0, 1, 2].map(k => at[i[n] * 3 + k] - at[i[0] * 3 + k]) as Vec3)), area = Math.hypot(...cross(p, q));
      for (let n = 0; n < some; n++) {
        const s = SPOTS[next++ % SPOTS.length], mix = (a: Float32Array, size: number, k: number) => s[0] * a[i[0] * size + k] + s[1] * a[i[1] * size + k] + s[2] * a[i[2] * size + k];
        const o = texel(Math.floor(mix(uv, 2, 0) * width), Math.floor(mix(uv, 2, 1) * height)) * 4, solid = (pbr?.baseColorFactor?.[3] ?? 1) * (color ? mix(color, 4, 3) : 1) * data[o + 3] / 255;
        const clear = area * (alphaMode === "MASK" ? +(solid >= alphaCutoff) : alphaMode === "BLEND" ? solid : 1), l = Math.round(1e5 * light(toLinear[data[o]], toLinear[data[o + 1]], toLinear[data[o + 2]]));
        lights[l] += clear; want += clear; have += clear * (FAINT + l / 1e5);
      }
    }
  }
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
