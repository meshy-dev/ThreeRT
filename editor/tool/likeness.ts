// Whether two picture files show the same. Other programs write pictures anew, as another kind of file or with other
// losses, and one that nobody has painted on is no change.
import { createHash } from "node:crypto";

const idOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** JPEG keeps the mean light of every 8 x 8 pixels well, and mean colours over 16 x 16. A picture that somebody has
 *  painted on is further off than this, of 255: one pixel from black to white takes the mean light 4 away. */
const LIGHT = { square: 8, apart: 1.5 }, COLOR = { square: 16, apart: 4 };
/** Between two PNGs, which lose nothing, every pixel counts, or one that was only blurred would pass for the same. Some
 *  programs multiply the colours with how clear they are and divide them again, which rounds them. */
const PIXEL = 3;
interface Seen { width: number; height: number; pixels?: Uint8Array; light: Float32Array; color: Float32Array }

async function look(bytes: Uint8Array): Promise<Seen | undefined> {
  const { default: sharp } = await import("sharp");
  try {
    const { data, info: { width, height } } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const means = (square: number, size: number, add: (to: Float32Array, at: number, i: number) => void) => {
      const across = Math.ceil(width / square), out = new Float32Array(across * Math.ceil(height / square) * size), counts = new Uint32Array(out.length / size);
      for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) { const at = (y / square | 0) * across + (x / square | 0); add(out, at * size, i); counts[at]++; }
      return out.map((v, i) => v / counts[i / size | 0]);
    };
    // What is under a clear pixel does not show, and not every program keeps it.
    const shown = (i: number, k: number) => data[i + k] * data[i + 3] / 255;
    const light = (i: number) => 0.299 * shown(i, 0) + 0.587 * shown(i, 1) + 0.114 * shown(i, 2);
    return { width, height, pixels: bytes[0] === 0x89 ? new Uint8Array(width * height).map((_, i) => light(i * 4)) : undefined, light: means(LIGHT.square, 1, (to, at, i) => { to[at] += light(i); }),
      color: means(COLOR.square, 4, (to, at, i) => { for (let k = 0; k < 3; k++) to[at + k] += shown(i, k); to[at + 3] += data[i + 3]; }) };
  } catch { return undefined; }
}
const near = (a: Float32Array | Uint8Array, b: Float32Array | Uint8Array, by: number) => a.every((v: number, i: number) => Math.abs(v - b[i]) <= by);

/** Looks at the pictures of a file beforehand and returns what compares one of them with one of the asset's. */
export async function likeness(ours: Uint8Array[], theirs: Uint8Array[]): Promise<(a: Uint8Array, b: Uint8Array) => boolean> {
  const names = new Map([...ours, ...theirs].map(p => [p, idOf(p)])), known = new Set(ours.map(p => names.get(p)!)), seen = new Map<string, Seen | undefined>();
  const name = (p: Uint8Array) => { let n = names.get(p); if (!n) names.set(p, n = idOf(p)); return n; };
  // Most of them come back as they were. One after another: a large picture takes a lot of memory while it is open.
  if (theirs.some(p => !known.has(name(p)))) for (const p of [...ours, ...theirs]) if (!seen.has(name(p))) seen.set(name(p), await look(p));
  return (a, b) => {
    if (name(a) === name(b)) return true;
    const p = seen.get(name(a)), q = seen.get(name(b));
    return !!p && !!q && p.width === q.width && p.height === q.height && near(p.light, q.light, LIGHT.apart) && near(p.color, q.color, COLOR.apart) && (!p.pixels || !q.pixels || near(p.pixels, q.pixels, PIXEL));
  };
}
