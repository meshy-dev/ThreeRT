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

interface Tri { p: Float64Array; n: Vec3; area: number; part: string; lab: Vec3; /** Linear colours of the corners. */ c: Float64Array; rough: number; metal: number; /** The light it gives off, up to a full white. */ glow: Vec3 }
interface Point { at: Vec3; t: Tri; lab(): Vec3 }
/** Surfaces that edits are held against again and again. */
const surfaces = new WeakMap<Model, Surface>();
/** An asset's surface, turned the way the player sees it. */
export class Surface {
  readonly up: string;
  /** Things measured once, by name. */
  readonly known = new Map<string, unknown>();
  once<T>(name: string, find: () => T): T { if (!this.known.has(name)) this.known.set(name, find()); return this.known.get(name) as T; }
  tris: Tri[] = [];
  min: Vec3 = [Infinity, Infinity, Infinity]; max: Vec3 = [-Infinity, -Infinity, -Infinity];
  area = 0;
  private grid?: { cells: Map<number, number[]>; step: number; last: number[] };
  readonly model: Model;

  constructor(model: Model, up: Vec3) {
    this.model = model; this.up = up.join();
    for (const part of model.parts) {
      const m = multiply(uprightFrame(up), part.toAsset), { index, position, color, look } = part, glow = look.emissive.map(v => Math.min(1, v * look.glow)) as Vec3;
      for (let t = 0; t < index.length; t += 3) {
        const p = new Float64Array(9), c = [0, 0, 0], corners = new Float64Array(9);
        for (let k = 0; k < 3; k++) {
          const v = index[t + k], q = move(m, [position[v * 3], position[v * 3 + 1], position[v * 3 + 2]]);
          p.set(q, k * 3);
          for (let i = 0; i < 3; i++) { c[i] += (corners[k * 3 + i] = look.color[i] * (color ? color[v * 4 + i] : 1)) / 3; this.min[i] = Math.min(this.min[i], q[i]); this.max[i] = Math.max(this.max[i], q[i]); }
        }
        const u = [p[3] - p[0], p[4] - p[1], p[5] - p[2]], w = [p[6] - p[0], p[7] - p[1], p[8] - p[2]];
        const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], l = Math.hypot(...n);
        if (!(l > 0)) continue;
        this.tris.push({ p, n: n.map(v => v / l) as Vec3, area: l / 2, part: part.name, lab: oklab(c), c: corners, rough: look.roughness, metal: look.metalness, glow });
        this.area += l / 2;
      }
    }
  }

  get size() { return Math.max(...this.max.map((v, i) => v - this.min[i])); }

  /** Points spread evenly over the surface, always the same ones. */
  sample(count: number, keep: (t: Tri) => boolean = () => true): Point[] {
    const tris = this.tris.filter(keep), total = tris.reduce((s, t) => s + t.area, 0), out: Point[] = [];
    let sum = 0, k = 0;
    for (const t of tris) {
      sum += t.area;
      for (; k < count && (k + 0.5) / count * total <= sum; k++) {
        // The golden-ratio sequence, folded into the triangle.
        let u = (k * 0.7548776662) % 1, v = (k * 0.5698402910) % 1;
        if (u + v > 1) { u = 1 - u; v = 1 - v; }
        const between = (p: Float64Array) => [0, 1, 2].map(i => p[i] + (p[3 + i] - p[i]) * u + (p[6 + i] - p[i]) * v) as Vec3;
        out.push({ t, at: between(t.p), lab: () => oklab(between(t.c)) });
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

/** Distance from a point to a triangle (Ericson, "Real-Time Collision Detection", 2005, section 5.1.5, written anew).
 *  `out` gets the point of the triangle that is closest. */
function toTriangle(q: Vec3, p: Float64Array, out?: number[]): number {
  const sub = (i: number, j: number) => [p[i] - p[j], p[i + 1] - p[j + 1], p[i + 2] - p[j + 2]], dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const ab = sub(3, 0), ac = sub(6, 0), ap = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  const segment = (i: number, d: number[]) => {
    const w = [q[0] - p[i], q[1] - p[i + 1], q[2] - p[i + 2]], t = Math.min(1, Math.max(0, dot(w, d) / (dot(d, d) || 1)));
    return { d: Math.hypot(w[0] - d[0] * t, w[1] - d[1] * t, w[2] - d[2] * t), at: () => [p[i] + d[0] * t, p[i + 1] + d[1] * t, p[i + 2] + d[2] * t] };
  };
  const aa = dot(ab, ab), bb = dot(ac, ac), c = dot(ab, ac), e = dot(ap, ab), f = dot(ap, ac), det = aa * bb - c * c;
  const u = (bb * e - c * f) / det, v = (aa * f - c * e) / det;
  if (u >= 0 && v >= 0 && u + v <= 1) {
    if (out) for (let k = 0; k < 3; k++) out[k] = p[k] + ab[k] * u + ac[k] * v;
    return Math.hypot(ap[0] - ab[0] * u - ac[0] * v, ap[1] - ab[1] * u - ac[1] * v, ap[2] - ab[2] * u - ac[2] * v);
  }
  const best = [segment(0, ab), segment(0, ac), segment(3, sub(6, 3))].reduce((a, b) => b.d < a.d ? b : a);
  if (out) for (const [k, x] of best.at().entries()) out[k] = x;
  return best.d;
}

// ------------------------------------------------------------------------------------------------ measures

const height = (t: Tri) => (t.p[1] + t.p[4] + t.p[7]) / 3;

export class Comparison {
  readonly a: Surface; readonly b: Surface;
  private readonly click?: Vec3; private readonly clicked?: string;
  /** `click` is in the asset's own space, like `up`. `clicked`: the part it hit. */
  constructor(before: Model, after: Model, up: Vec3, click?: Vec3, clicked?: string) {
    const known = surfaces.get(before);
    surfaces.set(before, this.a = known?.up === up.join() ? known : new Surface(before, up)); this.b = new Surface(after, up);
    this.click = click && turn(uprightFrame(up), click);
    this.clicked = clicked;
  }

  /** Whether a point is near the click. The old surface decides: a deep dent takes its own ground far away, but what
   *  went there was near. */
  private near(s: Surface, at: Vec3): boolean {
    let from: number[] = at;
    if (s !== this.a) { const { t } = this.a.nearest(at); toTriangle(at, t!.p, from = []); }
    return Math.hypot(...from.map((v, k) => v - this.click![k])) < 0.25 * this.a.size;
  }

  /** Points of a region, for how it looks. Near the click only the clicked part counts, not what is hidden under it. */
  private points(s: Surface, c: Check, count = 8000): Point[] {
    const by = c.region === "near" || c.region === "far", keep = this.keep(s, c), all = s.sample(count, by ? t => !c.part || t.part === c.part : keep);
    if (!by) return all;
    return all.filter(({ at, t }) => this.near(s, at) ? c.region === "near" && (!this.clicked || !!c.part || t.part === this.clicked) : c.region === "far");
  }

  private keep(s: Surface, { part, region }: Check) {
    const box = part ? s.tris.filter(t => t.part === part) : s.tris, lo = Math.min(...box.map(height)), hi = Math.max(...box.map(height));
    return (t: Tri) => {
      if (part && t.part !== part) return false;
      const h = (height(t) - lo) / (hi - lo || 1);
      if (region === "top") return h > 0.667 && t.n[1] > 0.3;
      if (region === "sides") return Math.abs(t.n[1]) < 0.6 && h > 0.1;
      if (region === "bottom") return h < 0.333 && t.n[1] < 0.3;
      return true;
    };
  }

  private one(name: string, s: Surface, c: Check): number { return s.once([name, c.part, c.region].join(), () => this.measure(name, s, c)); }

  private measure(name: string, s: Surface, c: Check): number {
    if (c.region === "near" || c.region === "far") {
      const points = this.points(s, c), mean = (f: (p: Point) => number) => points.reduce((n, p) => n + f(p), 0) / points.length;
      switch (name) {
        case "lightness": return mean(p => p.lab()[0]);
        case "chroma": return mean(p => Math.hypot(p.lab()[1], p.lab()[2]));
        case "shine": return mean(p => 1 - p.t.rough);
        case "metal": return mean(p => p.t.metal);
      }
      throw new Error(`${name} can't be measured ${c.region} the click`);
    }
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
      case "light": return mean(t => Math.max(...t.glow));
    }
    throw new Error("Unknown measure " + name);
  }

  private share(s: Surface, c: Check) {
    const want = [c.is ?? []].flat();
    if (c.region === "near" || c.region === "far") { const all = this.points(s, c); return all.filter(p => names(p.lab()).some(x => want.includes(x))).length / (all.length || 1); }
    const mine = s.tris.filter(this.keep(s, c));
    return mine.reduce((n, t) => n + (names(t.lab).some(x => want.includes(x)) ? t.area : 0), 0) / (mine.reduce((n, t) => n + t.area, 0) || 1);
  }

  /** The furthest any part of the surface went, in either direction, as a share of the object's size. */
  private moved(c: Check) {
    return this.b.once(["moved", c.part, c.region].join(), () => this.path(c));
  }

  private path(c: Check) {
    const { a, b } = this, inPart = c.part ? (t: Tri) => t.part === c.part : undefined, points = (s: Surface) => c.region === "near" || c.region === "far" ? s.sample(8000, inPart).filter(({ at }) => this.near(s, at) === (c.region === "near")) : s.sample(2500, this.keep(s, c));
    const far = (from: Surface, to: Surface) => points(from).reduce((n, { at }) => Math.max(n, to.nearest(at, inPart).d), 0);
    // The rim of a dent belongs to both sides. What the far side was is where it was.
    return Math.max(far(a, b), c.region === "far" ? 0 : far(b, a)) / a.size;
  }

  /** How far parts that touched have come apart. A single corner that still reaches over does not hold them together:
   *  it takes a fiftieth of the surface. */
  private apart() {
    const parts = [...new Set(this.a.tris.map(t => t.part))];
    const gap = (s: Surface, x: string, y: string) => {
      const d = s.sample(600, t => t.part === x).map(({ at }) => s.nearest(at, t => t.part === y, s.size / 4).d).sort((a, b) => a - b).slice(0, 12);
      return d.reduce((a, b) => a + b, 0) / d.length / s.size;
    }, both = (s: Surface, x: string, y: string) => Math.min(gap(s, x, y), gap(s, y, x));
    const pairs = this.a.once("pairs", () => parts.flatMap((x, i) => parts.slice(i + 1).map(y => [x, y])).filter(([x, y]) => both(this.a, x, y) < 0.015));
    return Math.max(0, ...pairs.map(([x, y]) => both(this.b, x, y)));
  }

  private changed(c: Check) {
    const points = this.points(this.b, c, c.region === "near" || c.region === "far" ? 8000 : 2500);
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

  /** What a note does not speak of stays as it was. A property that one of its checks measures is left to that check.
   *  `right`: the right result in words, `free`: what a person would let pass on this note all the same. */
  spared(checks: Check[], kind: string, note: string, right: string, free: string[] = []): Verdict[] {
    if (kind === "refuse") return [];
    const out: Verdict[] = [], open = new Set(free), parts = [...new Set(this.a.tris.map(t => t.part))], n = (v: number) => Math.round(v * 1000) / 1000;
    const wrong = (text: string) => { out.push({ ok: false, text: text + ", which nobody asked for" }); };
    const LOOK = ["lightness", "chroma", "shine"], SHAPE = ["height", "width", "topWidth", "bottomWidth", "volume", "unevenTop", "bumpiness", "moved"];
    if (kind === "vague") for (const m of [...LOOK, "shape", "width"]) open.add(m);
    for (const c of checks) {
      if (SHAPE.includes(c.m!) && !(c.m === "moved" && c.max !== undefined && !c.region)) open.add("shape");
      if (["width", "topWidth", "bottomWidth", "volume"].includes(c.m!)) open.add("width");
      // A cover or a new material brings its own shine, and "darker at the bottom" can be mud.
      if (["color", "cover", "paler", "chroma", "metal"].includes(c.m!) || (c.m === "lightness" && c.region)) for (const m of LOOK) open.add(m);
      if (c.m === "changed" && c.min !== undefined) for (const m of c.part ? LOOK : [...LOOK, "shape", "width"]) open.add(m);
      if (LOOK.includes(c.m!)) open.add(c.m!);
    }
    // Paint takes the metal away. Nothing but a word for it brings some.
    const metal = /gold|metal|rust|steel|iron|silver|copper|bronze|chrome/i.test(note + right), painted = open.has("chroma");
    // A steady glow in place of "glow when I come close" is a look-alike, which the reply was told not to give.
    if (/glow|gives? off light|lit up|emit/i.test(right)) open.add("light");
    const most: Record<string, number> = { lightness: 0.06, chroma: 0.05, shine: 0.15, metal: 0.1 };
    const change = (m: string, part: string) => [this.one(m, this.a, { part }), this.one(m, this.b, { part })];
    const looks = (part: string, names: string[], scale = 1) => { for (const m of names) { const [a, b] = change(m, part), d = m === "metal" && painted ? Math.max(0, b - a) : Math.abs(b - a); if (!(d <= most[m] * scale)) wrong(`${part} ${m} Δ ${n(b - a)}`); } };
    for (const p of parts) {
      looks(p, [...metal ? [] : ["metal"], ...LOOK].filter(m => !open.has(m)));
      const [dark, bright] = change("light", p);
      if (!open.has("light") && (dark < 0.01 ? bright > 0.01 : bright < dark / 2 && !checks.some(c => c.part === p && c.is))) wrong(`${p} gives off ${dark < bright ? "light" : "less light"}`);
    }
    if (!open.has("shape")) { const v = this.moved({}); if (v > 0.06) wrong(`moved ${n(v)}`); }
    // Taller is not much wider, though spikes stick out. A giant cap may well be thicker too.
    else if (!open.has("width")) for (const part of new Set(checks.filter(c => SHAPE.includes(c.m!)).map(c => c.part))) {
      const r = this.one("width", this.b, { part }) / this.one("width", this.a, { part });
      if (!(r > 0.62 && r < 1.6)) wrong(`${part ?? ""} width × ${n(r)}`);
    }
    // A note about one part leaves the others alone. They may move along with it.
    if (kind === "part") for (const p of parts) if (!open.has(p) && !checks.some(c => c.part === p)) {
      looks(p, LOOK.filter(m => open.has(m)), 0.5);
      for (const m of ["height", "width"]) { const [a, b] = change(m, p); if (!(b / a > 0.93 && b / a < 1.07)) wrong(`${p} ${m} × ${n(b / a)}`); }
    }
    return out;
  }

  /** `cannot`: what the reply says it could not do. */
  check(c: Check, cannot?: string): Verdict {
    const within = (v: number, [lo, hi]: Range) => (lo === null || v >= lo) && (hi === null || v <= hi), n = (v: number) => Math.round(v * 1000) / 1000;
    const where = [c.part, c.region].filter(Boolean).join(" ");
    if (c.refuse) { const v = this.changed({}); return { ok: v < 1e-6 && !!cannot, text: cannot ? v < 1e-6 ? "refused" : "refused, but changed something" : "did not refuse" }; }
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
    const before = this.one(c.m!, this.a, c), after = this.one(c.m!, this.b, c);
    let v = c.ratio ? after / before : c.delta ? after - before : after;
    // Squashing the whole object is no flat top, and stretching it brings no bumps back.
    if (c.m === "unevenTop" && c.ratio) {
      const { part } = c, own = v / (this.one("height", this.b, { part }) / this.one("height", this.a, { part }));
      v = c.ratio[0] === null ? Math.max(v, own) : c.ratio[1] === null ? Math.min(v, own) : v;
    }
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
