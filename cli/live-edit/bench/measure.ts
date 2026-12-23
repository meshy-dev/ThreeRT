// Measures what an edit did, for the checks in cli/live-edit/notes. It looks at two finished meshes and knows nothing
// of the operations, the plan or the model's reasons.
import type { Model, Vec3 } from "../../src/edit-model.ts";
import { move, multiply, turn, uprightFrame } from "../../src/edit-model.ts";

/** One line of a note's `check`. */
export interface Check {
  m?: string; ratio?: Range; delta?: Range; after?: Range; is?: string | string[]; min?: number; max?: number; part?: string; region?: Region; refuse?: boolean; partial?: boolean;
}
type Range = [number | null, number | null];
type Region = "top" | "sides" | "bottom" | "near" | "far";
export interface Verdict { ok: boolean; text: string }

// ------------------------------------------------------------------------------------------------ colour

/** Linear sRGB to OKLab (Ottosson, "A perceptual color space for image processing", 2020; public domain). */
export function oklab([r, g, b]: ArrayLike<number> & Iterable<number>): Vec3 {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

/** The names a person would give a colour. More than one near a border. */
export function names([L, a, b]: Vec3): string[] {
  const C = Math.hypot(a, b), h = (Math.atan2(b, a) * 180 / Math.PI + 360) % 360, out: string[] = [];
  if (L < 0.32) out.push("black");
  if (L > 0.86 && C < 0.06) out.push("white");
  if (C < 0.045 && L >= 0.25 && L <= 0.92) out.push("grey");
  if (C < 0.03 || (L < 0.2)) return out;
  if (h > 352 || h < 42) out.push(L > 0.72 ? "pink" : "red");
  if (h >= 330 && h <= 360 || h < 15) out.push("pink");
  if (h >= 32 && h < 78 && L > 0.55 && C > 0.09) out.push("orange");
  if (h >= 28 && h < 95 && L < 0.66 && C < 0.15) out.push("brown");
  if (h >= 78 && h < 115 && L > 0.62) out.push("yellow");
  if (h >= 105 && h < 168) out.push("green");
  if (h >= 160 && h < 225) out.push("turquoise");
  if (h >= 215 && h < 290) out.push("blue");
  if (h >= 285 && h < 345) out.push("purple");
  return out;
}

// ------------------------------------------------------------------------------------------------ the surface

interface Tri { p: Float64Array; n: Vec3; area: number; part: string; lab: Vec3; rough: number; metal: number; /** The light it gives off, up to a full white. */ glow: Vec3 }
/** An asset's surface, turned the way the player sees it. */
export class Surface {
  tris: Tri[] = [];
  min: Vec3 = [Infinity, Infinity, Infinity]; max: Vec3 = [-Infinity, -Infinity, -Infinity];
  area = 0;
  private grid?: { cells: Map<number, number[]>; step: number; last: number[] };
  readonly model: Model;

  constructor(model: Model, up: Vec3) {
    this.model = model;
    for (const part of model.parts) {
      const m = multiply(uprightFrame(up), part.toAsset), { index, position, color, look } = part, glow = look.emissive.map(v => Math.min(1, v * look.glow)) as Vec3;
      for (let t = 0; t < index.length; t += 3) {
        const p = new Float64Array(9), c = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
          const v = index[t + k], q = move(m, [position[v * 3], position[v * 3 + 1], position[v * 3 + 2]]);
          p.set(q, k * 3);
          for (let i = 0; i < 3; i++) { c[i] += look.color[i] * (color ? color[v * 4 + i] : 1) / 3; this.min[i] = Math.min(this.min[i], q[i]); this.max[i] = Math.max(this.max[i], q[i]); }
        }
        const u = [p[3] - p[0], p[4] - p[1], p[5] - p[2]], w = [p[6] - p[0], p[7] - p[1], p[8] - p[2]];
        const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], l = Math.hypot(...n);
        if (!(l > 0)) continue;
        this.tris.push({ p, n: n.map(v => v / l) as Vec3, area: l / 2, part: part.name, lab: oklab(c), rough: look.roughness, metal: look.metalness, glow });
        this.area += l / 2;
      }
    }
  }

  get size() { return Math.max(...this.max.map((v, i) => v - this.min[i])); }

  /** Points spread evenly over the surface, always the same ones. */
  sample(count: number, keep: (t: Tri) => boolean = () => true): { at: Vec3; t: Tri }[] {
    const tris = this.tris.filter(keep), total = tris.reduce((s, t) => s + t.area, 0), out: { at: Vec3; t: Tri }[] = [];
    let sum = 0, k = 0;
    for (const t of tris) {
      sum += t.area;
      for (; k < count && (k + 0.5) / count * total <= sum; k++) {
        // The golden-ratio sequence, folded into the triangle.
        let u = (k * 0.7548776662) % 1, v = (k * 0.5698402910) % 1;
        if (u + v > 1) { u = 1 - u; v = 1 - v; }
        const { p } = t;
        out.push({ t, at: [0, 1, 2].map(i => p[i] + (p[3 + i] - p[i]) * u + (p[6 + i] - p[i]) * v) as Vec3 });
      }
    }
    return out;
  }

  /** The nearest triangle to a point, and how far it is. Gives up beyond `limit`. */
  nearest(q: Vec3, keep?: (t: Tri) => boolean, limit = Infinity): { d: number; t?: Tri } {
    const { cells, step, last } = this.grid ??= this.index();
    // Search from the point of the grid's box that is closest to q; everything lies on the far side of it.
    const c = q.map((v, k) => Math.min(this.max[k], Math.max(this.min[k], v))), away = Math.hypot(...q.map((v, k) => v - c[k]));
    const at = c.map((v, k) => Math.floor((v - this.min[k]) / step));
    let best = limit, found: Tri | undefined;
    const seen = new Set<number>();
    for (let ring = 0; ring <= 26 && Math.hypot(away, Math.max(0, ring - 1) * step) < best; ring++) {
      const visit = (x: number, y: number, z: number) => {
        if (x < 0 || y < 0 || z < 0 || x > last[0] || y > last[1] || z > last[2]) return;
        for (const i of cells.get(key(x, y, z)) ?? []) {
          if (seen.has(i)) continue;
          seen.add(i);
          const t = this.tris[i];
          if (keep && !keep(t)) continue;
          const d = toTriangle(q, t.p);
          if (d < best) { best = d; found = t; }
        }
      };
      for (let x = -ring; x <= ring; x++) for (let y = -ring; y <= ring; y++) {
        const shell = Math.abs(x) === ring || Math.abs(y) === ring;
        for (let z = -ring; z <= ring; z += shell || !ring ? 1 : 2 * ring) visit(at[0] + x, at[1] + y, at[2] + z);
      }
    }
    return { d: best, t: found };
  }

  private index() {
    const step = this.size / 24 * 1.000001, last = this.max.map((v, k) => Math.floor((v - this.min[k]) / step)), cells = new Map<number, number[]>();
    for (const [i, { p }] of this.tris.entries()) {
      const lo = [0, 1, 2].map(k => Math.floor((Math.min(p[k], p[3 + k], p[6 + k]) - this.min[k]) / step)), hi = [0, 1, 2].map(k => Math.floor((Math.max(p[k], p[3 + k], p[6 + k]) - this.min[k]) / step));
      for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
        const k = key(x, y, z), c = cells.get(k);
        if (c) c.push(i); else cells.set(k, [i]);
      }
    }
    return { cells, step, last };
  }
}
const key = (x: number, y: number, z: number) => (x * 64 + y) * 64 + z;

/** Distance from a point to a triangle (Ericson, "Real-Time Collision Detection", 2005, section 5.1.5, written anew). */
function toTriangle(q: Vec3, p: Float64Array): number {
  const sub = (i: number, j: number) => [p[i] - p[j], p[i + 1] - p[j + 1], p[i + 2] - p[j + 2]], dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const ab = sub(3, 0), ac = sub(6, 0), ap = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  const segment = (i: number, d: number[]) => {
    const w = [q[0] - p[i], q[1] - p[i + 1], q[2] - p[i + 2]], t = Math.min(1, Math.max(0, dot(w, d) / (dot(d, d) || 1)));
    return Math.hypot(w[0] - d[0] * t, w[1] - d[1] * t, w[2] - d[2] * t);
  };
  const aa = dot(ab, ab), bb = dot(ac, ac), c = dot(ab, ac), e = dot(ap, ab), f = dot(ap, ac), det = aa * bb - c * c;
  const u = (bb * e - c * f) / det, v = (aa * f - c * e) / det;
  if (u >= 0 && v >= 0 && u + v <= 1) return Math.hypot(ap[0] - ab[0] * u - ac[0] * v, ap[1] - ab[1] * u - ac[1] * v, ap[2] - ab[2] * u - ac[2] * v);
  return Math.min(segment(0, ab), segment(0, ac), segment(3, sub(6, 3)));
}

// ------------------------------------------------------------------------------------------------ measures

const height = (t: Tri) => (t.p[1] + t.p[4] + t.p[7]) / 3;

export class Comparison {
  readonly a: Surface; readonly b: Surface;
  private readonly click?: Vec3;
  /** `click` is in the asset's own space, like `up`. */
  constructor(before: Model, after: Model, up: Vec3, click?: Vec3) {
    this.a = new Surface(before, up); this.b = new Surface(after, up);
    this.click = click && turn(uprightFrame(up), click);
  }

  private keep(s: Surface, { part, region }: Check) {
    const box = part ? s.tris.filter(t => t.part === part) : s.tris, lo = Math.min(...box.map(height)), hi = Math.max(...box.map(height));
    return (t: Tri) => {
      if (part && t.part !== part) return false;
      const h = (height(t) - lo) / (hi - lo || 1);
      if (region === "top") return h > 0.667 && t.n[1] > 0.3;
      if (region === "sides") return Math.abs(t.n[1]) < 0.6 && h > 0.1;
      if (region === "bottom") return h < 0.333 && t.n[1] < 0.3;
      if (region === "near" || region === "far") {
        const c = [0, 1, 2].map(k => (t.p[k] + t.p[3 + k] + t.p[6 + k]) / 3), d = Math.hypot(...c.map((v, k) => v - this.click![k])) / this.a.size;
        return region === "near" ? d < 0.25 : d >= 0.25;
      }
      return true;
    };
  }

  private one(name: string, s: Surface, c: Check): number {
    const keep = this.keep(s, c), mine = s.tris.filter(keep);
    if (!mine.length) return NaN;
    const mean = (f: (t: Tri) => number) => { const total = mine.reduce((n, t) => n + t.area, 0); return mine.reduce((n, t) => n + f(t) * t.area, 0) / total; };
    const extent = (tris: { p: ArrayLike<number> }[], k: number) => { let lo = Infinity, hi = -Infinity; for (const { p } of tris) for (let i = k; i < 9; i += 3) { lo = Math.min(lo, p[i]); hi = Math.max(hi, p[i]); } return hi - lo; };
    switch (name) {
      case "height": return extent(mine, 1);
      case "width": return Math.max(extent(mine, 0), extent(mine, 2));
      case "topWidth": case "bottomWidth": {
        let lo = Infinity, hi = -Infinity;
        for (const { p } of mine) for (const i of [1, 4, 7]) { lo = Math.min(lo, p[i]); hi = Math.max(hi, p[i]); }
        const pts = s.sample(8000, keep).filter(({ at }) => name === "topWidth" ? at[1] > hi - (hi - lo) / 4 : at[1] < lo + (hi - lo) / 4).map(x => x.at);
        return Math.max(...[0, 2].map(k => Math.max(...pts.map(q => q[k])) - Math.min(...pts.map(q => q[k]))));
      }
      case "volume": return Math.abs(mine.reduce((n, { p }) => n + (p[0] * (p[4] * p[8] - p[5] * p[7]) - p[1] * (p[3] * p[8] - p[5] * p[6]) + p[2] * (p[3] * p[7] - p[4] * p[6])) / 6, 0));
      case "unevenTop": {
        // Heights under a grid of vertical lines over the middle of the object.
        const box = [0, 2].map(k => { let lo = Infinity, hi = -Infinity; for (const { p } of mine) for (let i = k; i < 9; i += 3) { lo = Math.min(lo, p[i]); hi = Math.max(hi, p[i]); } return [(lo + hi) / 2, (hi - lo) / 2]; });
        const heights: number[] = [], n = 14, top = Array<number>(n * n).fill(-Infinity);
        const px = (i: number, k: number) => box[k][0] + box[k][1] * 0.55 * ((i + 0.5) / n * 2 - 1);
        for (const { p, n: normal } of mine) if (normal[1] > 1e-6) for (let i = 0; i < n; i++) {
          const x = px(i, 0);
          if (x < Math.min(p[0], p[3], p[6]) || x > Math.max(p[0], p[3], p[6])) continue;
          for (let j = 0; j < n; j++) {
            const z = px(j, 1), d = (p[5] - p[8]) * (p[0] - p[6]) + (p[6] - p[3]) * (p[2] - p[8]);
            const u = ((p[5] - p[8]) * (x - p[6]) + (p[6] - p[3]) * (z - p[8])) / d, v = ((p[8] - p[2]) * (x - p[6]) + (p[0] - p[6]) * (z - p[8])) / d;
            if (u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) top[i * n + j] = Math.max(top[i * n + j], u * p[1] + v * p[4] + (1 - u - v) * p[7]);
          }
        }
        for (const h of top) if (h > -Infinity) heights.push(h);
        const m = heights.reduce((a, b) => a + b, 0) / heights.length;
        return Math.sqrt(heights.reduce((a, b) => a + (b - m) ** 2, 0) / heights.length) + 1e-3 * s.size;
      }
      case "bumpiness": return bumpiness(mine, s.size);
      case "lightness": return mean(t => t.lab[0]);
      case "chroma": return mean(t => Math.hypot(t.lab[1], t.lab[2]));
      case "shine": return mean(t => 1 - t.rough);
      case "metal": return mean(t => t.metal);
    }
    throw new Error("Unknown measure " + name);
  }

  private share(s: Surface, c: Check) {
    const mine = s.tris.filter(this.keep(s, c)), want = [c.is ?? []].flat();
    return mine.reduce((n, t) => n + (names(t.lab).some(x => want.includes(x)) ? t.area : 0), 0) / (mine.reduce((n, t) => n + t.area, 0) || 1);
  }

  /** The furthest any part of the surface went, in either direction, as a share of the object's size. */
  private moved(c: Check) {
    const { a, b } = this, inPart = c.part ? (t: Tri) => t.part === c.part : undefined, far = (from: Surface, to: Surface) => Math.max(0, ...from.sample(2500, this.keep(from, c)).map(({ at }) => to.nearest(at, inPart).d));
    return Math.max(far(a, b), far(b, a)) / a.size;
  }

  private apart() {
    const parts = [...new Set(this.a.tris.map(t => t.part))];
    let worst = 0;
    const gap = (s: Surface, x: string, y: string) => {
      let least = Infinity;
      for (const { at } of s.sample(1500, t => t.part === x)) least = s.nearest(at, t => t.part === y, least).d;
      return least / s.size;
    };
    for (const [i, x] of parts.entries()) for (const y of parts.slice(i + 1)) if (gap(this.a, x, y) < 0.015) worst = Math.max(worst, gap(this.b, x, y));
    return worst;
  }

  private changed(c: Check) {
    const points = this.b.sample(2500, this.keep(this.b, c));
    let move = 0, color = 0, gloss = 0;
    for (const { at, t } of points) {
      const n = this.a.nearest(at, o => o.part === t.part);
      move += n.d / this.a.size / points.length;
      color += Math.hypot(...t.lab.map((v, k) => v - n.t!.lab[k])) / points.length;
      color += Math.hypot(...t.glow.map((v, k) => v - n.t!.glow[k])) / points.length;
      gloss += (Math.abs(t.rough - n.t!.rough) + Math.abs(t.metal - n.t!.metal)) * 0.2 / points.length;
    }
    return move + color + gloss;
  }

  /** Light from parts that gave none before. A lamp that is on may get another colour or size. */
  private lit() {
    const bright = (t: Tri) => t.glow[0] + t.glow[1] + t.glow[2], had = new Set(this.a.tris.filter(t => bright(t) > 0.01).map(t => t.part));
    return this.b.tris.reduce((n, t) => n + (had.has(t.part) ? 0 : bright(t) * t.area), 0) / this.b.area;
  }

  /** `cannot`: what the reply says it could not do. `glows`: the note asks for light. */
  check(c: Check, cannot?: string, glows = false): Verdict {
    const within = (v: number, [lo, hi]: Range) => (lo === null || v >= lo) && (hi === null || v <= hi), n = (v: number) => Math.round(v * 1000) / 1000;
    const where = [c.part, c.region].filter(Boolean).join(" ");
    if (c.refuse) { const v = this.changed({}); return { ok: v < 1e-6 && !!cannot, text: cannot ? v < 1e-6 ? "refused" : "refused, but changed something" : "did not refuse" }; }
    // A steady glow in place of "glow when I come close" is a look-alike, which the reply was told not to give.
    if (c.partial && !glows && this.lit() > 0.01) return { ok: false, text: "glows all the time in place of what it can't do" };
    if (c.partial) return { ok: !!cannot, text: cannot ? "says what it could not do" : "does not say what it could not do" };
    if (c.m === "color") {
      const mine = this.b.tris.filter(this.keep(this.b, c)), total = mine.reduce((s, t) => s + t.area, 0);
      const lab = [0, 1, 2].map(k => mine.reduce((s, t) => s + t.lab[k] * t.area, 0) / total) as Vec3, got = names(lab);
      return { ok: [c.is!].flat().some(x => got.includes(x)), text: `${where} colour is ${got.join("/") || "no name"} (${lab.map(n).join(" ")}), wanted ${[c.is!].flat().join("/")}` };
    }
    if (c.m === "cover") {
      const after = this.share(this.b, c), v = c.ratio ? after / (this.share(this.a, c) || 1e-9) : after;
      return { ok: within(v, c.ratio ?? c.after!), text: `${where} ${[c.is!].flat()} ${c.ratio ? "ratio" : "share"} ${n(v)}, wanted ${c.ratio ?? c.after}` };
    }
    if (c.m === "moved" || c.m === "apart" || c.m === "changed") {
      const v = c.m === "moved" ? this.moved(c) : c.m === "apart" ? this.apart() : this.changed(c);
      return { ok: (c.min === undefined || v >= c.min) && (c.max === undefined || v <= c.max), text: `${where} ${c.m} ${n(v)}, wanted ${c.min !== undefined ? "≥ " + c.min : ""}${c.max !== undefined ? "≤ " + c.max : ""}` };
    }
    if (c.m === "paler") {
      const l = this.one("lightness", this.b, c) - this.one("lightness", this.a, c), k = this.one("chroma", this.b, c) - this.one("chroma", this.a, c);
      return { ok: l > 0.01 || k < -0.01, text: `${where} lightness ${n(l)}, chroma ${n(k)}` };
    }
    const before = this.one(c.m!, this.a, c), after = this.one(c.m!, this.b, c), v = c.ratio ? after / before : c.delta ? after - before : after;
    return { ok: within(v, c.ratio ?? c.delta ?? c.after!), text: `${where} ${c.m} ${c.ratio ? "×" : c.delta ? "Δ" : ""} ${n(v)}, wanted ${c.ratio ?? c.delta ?? c.after}` };
  }
}

/** How much the surface bends, over its area: the angle across every edge times the edge's length. The size cancels out. */
function bumpiness(tris: Tri[], size: number): number {
  const edges = new Map<string, Tri>(), id = (p: Float64Array, k: number) => [p[k], p[k + 1], p[k + 2]].map(v => Math.round(v / size * 2e4)).join();
  let sum = 0, area = 0;
  for (const t of tris) {
    area += t.area;
    const c = [0, 3, 6].map(k => id(t.p, k));
    for (let e = 0; e < 3; e++) {
      const a = c[e], b = c[(e + 1) % 3], k = a < b ? a + "|" + b : b + "|" + a, other = edges.get(k);
      if (!other) { edges.set(k, t); continue; }
      const dot = t.n[0] * other.n[0] + t.n[1] * other.n[1] + t.n[2] * other.n[2], i = e * 3, j = (e + 1) % 3 * 3;
      sum += Math.acos(Math.min(1, Math.max(-1, dot))) * Math.hypot(t.p[i] - t.p[j], t.p[i + 1] - t.p[j + 1], t.p[i + 2] - t.p[j + 2]);
    }
  }
  return sum / area * size;
}
