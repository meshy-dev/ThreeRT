// The one catalogue of operations. The CLI's help, the validator, the LLM's instructions and the sliders are all
// made from this list, so an operation or a range is written down once.
//
// Amounts are shares (0 to 1) of the object's own size, so the same number means the same thing for a pebble and a
// cliff. "Top" is the top as the player sees it: Body.orient has turned the points before an operation runs.
import { covering, hexToLinear, NO_POINT, type Body, type Limb, type Part, type Vec3 } from "./model.ts";
import { partsIn, rehung } from "./parts.ts";

export type Where = "all" | "top" | "sides" | "bottom" | "click";
/** `near`: a slider goes this far to both sides of the value it starts from, where the whole range would be no use. */
export interface NumberParam { kind: "number"; unit: string; min: number; max: number; default: number; step: number; doc: string; near?: number; /** What its slider is called, when nobody gives it a name. */ called?: string }
export interface ChoiceParam { kind: "choice"; choices: string[]; default: string; doc: string }
export interface ColorParam { kind: "color"; default: string; doc: string }
/** `before`: only for a value that an operation gets later, the one with which it does what it did without. Files that were
 *  saved until then mean this one, so it never changes. `default` is for new steps, and can. */
export type Param = (NumberParam | ChoiceParam | ColorParam) & { before?: number | string };
export type Values = Record<string, number | string>;

export interface Target {
  /** A part's name. Absent: the whole object. */
  part?: string;
  where?: Where;
  /** Only this high up and higher, as a share of the height. `below` is the other end. */
  above?: number; below?: number;
}
/** What an operation gets to work with. `n` and `s` read a value that has been checked and filled in. */
export interface Job {
  body: Body; target: Target; seed: number;
  /** The name of the step's file with parts. */
  file?: string;
  /** The clicked point and the surface direction there. */
  at?: Vec3; facing?: Vec3;
  /** The player's right and away-from-the-player directions. */
  right: Vec3; away: Vec3;
  n(name: string): number; s(name: string): string; warn(message: string): void;
}
export interface Operation {
  doc: string; says: string; where: Where[]; params: Record<string, Param>; run(job: Job): void;
  /** It sets a material's values, so it can't stop halfway up a part: no above and below. */
  whole?: boolean;
  /** It gives its target another form as a whole. A part that only touches the target must not bend along. */
  form?: boolean;
  /** It goes by the player's right and away, which its steps then keep. */
  view?: boolean;
  /** It needs a file, so no plan can ask for it: only threert edit replace makes such a step. */
  file?: boolean;
  /** It says where the object stands and leaves its shape alone, so evaluate() passes over it and no exported
   *  file has it. It is about a whole object of the scene, so it takes no part. */
  scene?: boolean;
}

const share = (doc: string, min: number, max: number, def: number, step = 0.01, unit = "of the object's size"): NumberParam =>
  ({ kind: "number", unit, min, max, default: def, step, doc });
const strength = (doc: string, def: number): NumberParam => share(doc, 0, 1, def, 0.01, "0 none, 1 full");
const metres = (doc: string, called: string): NumberParam => ({ kind: "number", unit: "metres", min: -10000, max: 10000, default: 0, step: 0.01, near: 5, doc, called });
const times = (doc: string, max = 5): NumberParam => share(doc, 0.1, max, 1, 0.01, "times its present size");

// ------------------------------------------------------------------------------------------------ noise

/** A whole number from whole numbers, the same in every engine. (The two mixing rounds: Chris Wellons, hash-prospector,
 *  public domain. The multipliers before them are arbitrary large odd numbers.) */
function hash(x: number, y: number, z: number, seed: number) {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x5f356495) ^ Math.imul(seed, 0x2c1b3c6d);
  h = Math.imul(h ^ h >>> 15, 0x2c1b3c6d);
  h = Math.imul(h ^ h >>> 12, 0x297a2d39);
  return (h ^ h >>> 15) >>> 0;
}
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (v: number, a = 0, b = 1) => v < a ? a : v > b ? b : v;
const smoothstep = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };

/** Gradient noise, about -1..1 (Perlin, "Improving Noise", 2002, with a seeded hash in place of its table). */
function gradientNoise(x: number, y: number, z: number, seed: number) {
  const [i, j, k] = [Math.floor(x), Math.floor(y), Math.floor(z)], [u, v, w] = [x - i, y - j, z - k];
  const corner = (a: number, b: number, c: number) => {
    const h = hash(i + a, j + b, k + c, seed) % 12, [p, q, r] = [u - a, v - b, w - c];
    const g = h < 8 ? p : q, f = h < 4 ? q : h === 8 || h === 9 || h < 8 ? r : p;
    return (h & 1 ? -g : g) + (h & 2 ? -f : f);
  };
  const [s, t, o] = [fade(u), fade(v), fade(w)];
  return mix(
    mix(mix(corner(0, 0, 0), corner(1, 0, 0), s), mix(corner(0, 1, 0), corner(1, 1, 0), s), t),
    mix(mix(corner(0, 0, 1), corner(1, 0, 1), s), mix(corner(0, 1, 1), corner(1, 1, 1), s), t), o);
}
const layered = (x: number, y: number, z: number, seed: number) =>
  (gradientNoise(x, y, z, seed) + gradientNoise(x * 2.03, y * 2.03, z * 2.03, seed + 1) / 2 + gradientNoise(x * 4.1, y * 4.1, z * 4.1, seed + 2) / 4) / 1.3;

/** Flat, tilted chips: every point takes the plane of its nearest cell (cells: Worley, "A Cellular Texture Basis
 *  Function", 1996). About -1..1, with steps between the chips. */
function chips(x: number, y: number, z: number, seed: number) {
  const [i, j, k] = [Math.floor(x), Math.floor(y), Math.floor(z)];
  let best = Infinity, value = 0;
  for (let a = i - 1; a <= i + 1; a++) for (let b = j - 1; b <= j + 1; b++) for (let c = k - 1; c <= k + 1; c++) {
    const h = hash(a, b, c, seed);
    const [p, q, r] = [x - a - (h & 1023) / 1023, y - b - (h >>> 10 & 1023) / 1023, z - c - (h >>> 20 & 1023) / 1023];
    const d = p * p + q * q + r * r;
    if (d >= best) continue;
    best = d;
    const g = hash(a, b, c, seed + 77);
    value = (g & 255) / 255 - 0.5 + p * ((g >>> 8 & 255) / 128 - 1) + q * ((g >>> 16 & 255) / 128 - 1) + r * ((g >>> 24) / 128 - 1);
  }
  return clamp(value, -1, 1);
}

/** Sine and cosine of an angle in degrees, from arithmetic alone (Taylor series after reducing to an eighth turn). */
function sincos(degrees: number): [number, number] {
  let quarter = Math.round(degrees / 90);
  const x = (degrees - quarter * 90) * 0.017453292519943295, x2 = x * x;
  const s = x * (1 - x2 / 6 * (1 - x2 / 20 * (1 - x2 / 42 * (1 - x2 / 72 * (1 - x2 / 110)))));
  const c = 1 - x2 / 2 * (1 - x2 / 12 * (1 - x2 / 30 * (1 - x2 / 56 * (1 - x2 / 90 * (1 - x2 / 132)))));
  quarter = (quarter % 4 + 4) % 4;
  return quarter === 0 ? [s, c] : quarter === 1 ? [c, -s] : quarter === 2 ? [-s, -c] : [-c, s];
}

// ------------------------------------------------------------------------------------------------ targets

interface Frame { min: Vec3; max: Vec3; height: number; size: number; mask: Float64Array }

/** The box and size of what a step is about: the named part, or the whole object. */
function frameOf(job: Job): Frame {
  const mask = job.body.mask(job.target.part), { min, max } = job.body.bounds(mask);
  const size = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  return { min, max, height: max[1] - min[1] || 1e-9, size, mask };
}

/**
 * How strongly each point belongs to the target, 0 to 1, with soft edges. `facing` is for things that lie on a surface:
 * the top is then whatever faces up, not the highest region.
 */
function region(job: Job, f: Frame, facing: boolean, radius = 0.25): Float64Array {
  const { body, target } = job, { p } = body, n = body.normals(), out = new Float64Array(body.count);
  const where = target.where ?? "all", at = job.at && body.local(job.at);
  if (where === "click" && !at) throw new Error("There is no clicked point");
  const reach = radius * f.size;
  // On something as flat as a floor, the low places are the top too.
  const tall = smoothstep(0.05, 0.3, f.height / f.size);
  for (let i = 0; i < out.length; i++) {
    if (!f.mask[i]) continue;
    // One side of a sheet faces up when the other faces down.
    const h = (p[i * 3 + 1] - f.min[1]) / f.height, up = body.sheet?.[i] ? Math.abs(n[i * 3 + 1]) * (where === "bottom" ? -1 : 1) : n[i * 3 + 1];
    let w = 1;
    if (where === "top") w = facing ? smoothstep(0.2, 0.6, up) * mix(1, smoothstep(0.1, 0.4, h), tall) : smoothstep(0.55, 0.8, h);
    else if (where === "bottom") w = facing ? smoothstep(0.2, 0.6, -up) : smoothstep(0.45, 0.2, h);
    else if (where === "sides") w = smoothstep(0.75, 0.5, Math.abs(up));
    else if (where === "click") {
      const [x, y, z] = [p[i * 3] - at![0], p[i * 3 + 1] - at![1], p[i * 3 + 2] - at![2]];
      const t = Math.min(1, (x * x + y * y + z * z) / (reach * reach));
      w = (1 - t) * (1 - t);
    }
    out[i] = w * within(target, h);
  }
  return out;
}

/** How much a point faces a direction, -1 to 1. On a sheet, the side that faces it counts. */
function towards(body: Body, i: number, d: Vec3) {
  const n = body.normals(), v = n[i * 3] * d[0] + n[i * 3 + 1] * d[1] + n[i * 3 + 2] * d[2];
  return body.sheet?.[i] ? Math.abs(v) : v;
}

const EDGE = 0.05;
/** How much a height (0 bottom, 1 top) belongs to the band between `above` and `below`, with soft edges. */
function within({ above = 0, below = 1 }: Target, h: number) {
  return (above > 0 ? smoothstep(above - EDGE, above + EDGE, h) : 1) * (below < 1 ? smoothstep(below + EDGE, below - EDGE, h) : 1);
}
const banded = ({ above = 0, below = 1 }: Target) => above > 0 || below < 1;
/** How far through the band a height is, 0 to 1. */
const through = ({ above = 0, below = 1 }: Target, h: number) => clamp((h - above) / (below - above));

const only = (w: Float64Array) => w.some(v => v > 0);
function needPoints(job: Job, w: Float64Array) {
  if (!only(w)) job.warn("nothing lies in that place, so this step changed nothing");
}

// ------------------------------------------------------------------------------------------------ colour

/** Gives a part new colours. The material takes the brightest value per channel and the vertices the rest of it, so
 *  vertex colours stay within 0..1 as glTF wants them. `fresh`: how much of the old colour the new one replaces, also
 *  where a picture has it. */
function repaint(job: Job, limb: Limb, weight: Float64Array, colour: (now: Vec3, w: number, point: number) => Vec3, fresh = 0) {
  const { point } = limb, { body } = job, where = job.target.where, sign = where === "top" ? 1 : where === "bottom" ? -1 : 0;
  // Snow on a leaf lies on its upper side only, though both sides share their points.
  const side = sign && body.sheet && limb.point.some(i => body.sheet![i]) ? body.facing(limb) : undefined;
  if (!point.some(i => weight[i] > 0)) return;
  const count = point.length, amount = Float64Array.from(point, (i, v) => weight[i] * (side && body.sheet![i] && side[v * 3 + 1] * sign < 0 ? 0 : 1));
  limb.painted = true;
  body.paint(limb, coat => {
    const base = coat.look.color, want = new Float64Array(count * 3), most: Vec3 = [0, 0, 0], c = coat.color, was = coat.paint;
    // The paint's own share of what is wanted. The rest is the old colour, as far as it is still there.
    const own = fresh || was ? new Float64Array(count * 3) : undefined, covers = was && covering(was, c);
    for (let v = 0; v < count; v++) {
      if (point[v] === NO_POINT) continue;
      const now: Vec3 = c ? [base[0] * c[v * 4], base[1] * c[v * 4 + 1], base[2] * c[v * 4 + 2]] : base;
      const w = amount[v], next = w > 0 ? colour(now, w, point[v]) : now;
      // Red paint has no green, and black nothing at all. What a lighter one gains there is paint as well.
      const cover = !covers ? 0 : now.some(n => n > 0) ? covers[v] : 1;
      for (let k = 0; k < 3; k++) {
        want[v * 3 + k] = clamp(next[k]);
        most[k] = Math.max(most[k], want[v * 3 + k]);
        const share = was && now[k] ? base[k] * was[v * 3 + k] : 0, more = want[v * 3 + k] - now[k];
        if (own) own[v * 3 + k] = fresh ? clamp(next[k] - (now[k] - share) * (1 - w * fresh)) : share + more * (more > 0 ? cover : share && share / now[k]);
      }
    }
    // Vertex 0 can belong to another part that shares the list.
    const same = point.every((i, v) => i === NO_POINT || most.every((m, k) => want[v * 3 + k] === m));
    coat.look = { ...coat.look, color: most.map(v => Math.round(v * 1e6) / 1e6) as Vec3 };
    if (own) coat.paint = Float32Array.from(own, (v, i) => coat.look.color[i % 3] ? Math.min(1, v / coat.look.color[i % 3]) : 0);
    if (same && !c) return;
    const color = new Float32Array(count * 4);
    for (let v = 0; v < count; v++) {
      for (let k = 0; k < 3; k++) color[v * 4 + k] = same || !coat.look.color[k] ? 1 : Math.min(1, want[v * 3 + k] / coat.look.color[k]);
      color[v * 4 + 3] = c ? c[v * 4 + 3] : 1;
    }
    coat.color = color;
  });
}

const lightness = ([r, g, b]: Vec3) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** What a surface can be covered with: colour, a second colour to break it up, and how rough it is. */
const COVERS: Record<string, { color: string; second: string; roughness: number }> = {
  moss: { color: "#4f7a28", second: "#2f5a1c", roughness: 0.95 },
  grass: { color: "#5f9a2e", second: "#3d7420", roughness: 0.9 },
  snow: { color: "#f4f7fb", second: "#dfe8f2", roughness: 0.7 },
  ice: { color: "#bfe3f2", second: "#8cc6e0", roughness: 0.12 },
  dirt: { color: "#5a4128", second: "#3d2c1a", roughness: 1 },
  mud: { color: "#4a3320", second: "#38261a", roughness: 0.35 },
  sand: { color: "#d2b37a", second: "#b8965c", roughness: 1 },
  dust: { color: "#b5aa98", second: "#a0957f", roughness: 1 },
  rust: { color: "#8f4a20", second: "#5f2c14", roughness: 0.95 },
  soot: { color: "#1c1a19", second: "#2b2826", roughness: 1 },
};

// ------------------------------------------------------------------------------------------------ the operations

export const OPERATIONS: Record<string, Operation> = {
  flatten: {
    doc: "Levels the highest part (or the lowest, or the clicked spot) into a flat plane. The rest keeps its shape. The object gets lower by the depth; add a scale of the height when it has to stay as tall.",
    says: "flatter on top, something to stand on, level it off, like a table",
    where: ["top", "bottom", "click"],
    params: {
      amount: strength("how level it gets", 0.9),
      depth: share("how far below the highest point the flat plane lies. More depth gives a wider flat area", 0.02, 0.8, 0.35, 0.01, "of the height"),
    },
    run(job) {
      const f = frameOf(job), { body } = job, depth = job.n("depth");
      if (!job.n("amount")) return;
      // What lies under another part, such as a box under its lid, must not end up in the same plane and flicker.
      const amount = Math.min(job.n("amount"), limbsOf(job).length > 1 ? 0.985 : 1);
      body.refine(f.size / 18, f.mask);
      if (job.target.where === "click") return flattenSpot(job, amount, depth);
      const sign = job.target.where === "bottom" ? -1 : 1, mask = body.mask(job.target.part), { p } = body;
      const plane = sign > 0 ? f.max[1] - depth * f.height : f.min[1] + depth * f.height;
      const w = new Float64Array(body.count), band = depth * f.height * 0.5;
      for (let i = 0; i < w.length; i++) if (mask[i]) {
        const over = (p[i * 3 + 1] - plane) * sign;
        // Peaks come down to the plane. Dips just below it that face up are filled, so the plane has no holes.
        w[i] = over > 0 ? 1 : towards(body, i, [0, sign, 0]) > 0.3 ? smoothstep(-band, 0, over) * 0.8 : 0;
      }
      // What hung over the edge ends up under the new surface, not in it, where the two would flicker.
      for (let i = 0; i < w.length; i++) {
        const y = plane - sign * 0.012 * f.height * smoothstep(0.05, -0.3, towards(body, i, [0, sign, 0]));
        w[i] *= within(job.target, (p[i * 3 + 1] - f.min[1]) / f.height);
        p[i * 3 + 1] += (y - p[i * 3 + 1]) * amount * w[i];
      }
      body.touch(w);
    },
  },

  scale: {
    doc: "Makes the whole object or one part bigger or smaller. It keeps standing where it stands, and parts on top of a scaled part move with it. width is both horizontal directions.",
    says: "bigger, twice as tall, wider, fatter, thinner, squash it, longer legs",
    form: true,
    where: ["all"],
    params: { size: times("in every direction"), height: times("up and down only"), width: times("sideways only") },
    run(job) {
      const f = frameOf(job), { body, target } = job;
      const tall = job.n("size") * job.n("height"), wide = job.n("size") * job.n("width"), band = banded(target);
      if (tall === 1 && wide === 1) return;
      if (band) { body.refine(f.size / 20, f.mask); f.mask = body.mask(target.part); }
      const { p } = body, high = (i: number) => (p[i * 3 + 1] - f.min[1]) / f.height;
      let [cx, cz] = [(f.min[0] + f.max[0]) / 2, (f.min[2] + f.max[2]) / 2];
      // How much higher each height ends up: the band stretches and carries what is above it.
      const grown = [0], steps = 200;
      for (let k = 0; k < steps; k++) grown.push(grown[k] + (tall - 1) * within(target, (k + 0.5) / steps) / steps);
      const rise = (h: number) => { const x = clamp(h) * steps, k = Math.min(steps - 1, Math.floor(x)); return (mix(grown[k], grown[k + 1], x - k)) * f.height; };
      if (band) {
        const inside = f.mask.map((m, i) => m && within(target, high(i)) > 0.5 ? 1 : 0);
        if (only(inside)) { const { min, max } = body.bounds(inside); cx = (min[0] + max[0]) / 2; cz = (min[2] + max[2]) / 2; }
        else job.warn("nothing lies between those heights, so this step changed little");
      }
      const lift = target.part ? carried(job, f) : undefined, gain = grown[steps] * f.height;
      // A part that only hangs from something above keeps its upper end in place.
      const sink = lift?.hangs ? gain : 0;
      for (let i = 0; i < body.count; i++) {
        if (f.mask[i]) {
          const h = high(i), k = 1 + (wide - 1) * within(target, h);
          p[i * 3] = cx + (p[i * 3] - cx) * k;
          p[i * 3 + 1] += rise(h) - sink;
          p[i * 3 + 2] = cz + (p[i * 3 + 2] - cz) * k;
        } else if (lift?.mask[i]) p[i * 3 + 1] += lift.hangs ? -gain : gain;
      }
      body.touch(lift ? f.mask.map((m, i) => m || lift.mask[i]) : f.mask);
      const limbs = limbsOf(job), whole = !target.part && !band && body.limbs.every(l => !l.part.bones || limbs.includes(l));
      if (!band && (wide !== 1 || tall !== 1)) body.scaled(limbs, [wide, tall, wide], [cx, f.min[1] - (tall === 1 ? 0 : sink / (1 - tall)), cz], whole);
      if (wide !== 1 || tall !== 1) stiff(job, whole);
    },
  },

  taper: {
    doc: "Narrows or widens towards the top, or towards the bottom.",
    says: "pointier, cone, narrower at the top, top-heavy, wide base",
    form: true,
    where: ["all"],
    params: {
      top: share("width at the very top", 0.05, 3, 0.4, 0.01, "times its present width"),
      bottom: share("width at the very bottom", 0.05, 3, 1, 0.01, "times its present width"),
    },
    run(job) {
      if (job.n("top") === 1 && job.n("bottom") === 1) return;
      const f = frameOf(job), { body } = job;
      body.refine(f.size / 14, f.mask);
      const mask = body.mask(job.target.part), { p } = body, [cx, cz] = [(f.min[0] + f.max[0]) / 2, (f.min[2] + f.max[2]) / 2];
      for (let i = 0; i < body.count; i++) if (mask[i]) {
        const h = (p[i * 3 + 1] - f.min[1]) / f.height, k = 1 + (mix(job.n("bottom"), job.n("top"), through(job.target, h)) - 1) * within(job.target, h);
        p[i * 3] = cx + (p[i * 3] - cx) * k;
        p[i * 3 + 2] = cz + (p[i * 3 + 2] - cz) * k;
      }
      body.touch(mask);
      stiff(job);
    },
  },

  roughen: {
    doc: "Adds bumps to the surface. jagged turns soft bumps into sharp chips and edges.",
    says: "bumpier, jagged, spiky, craggy, battered, dented all over, weathered",
    where: ["all", "top", "sides", "bottom", "click"],
    params: {
      amount: share("height of the bumps", 0, 0.2, 0.04, 0.005),
      grain: share("width of one bump. Small is fine detail, large is lumps", 0.04, 0.5, 0.16),
      jagged: strength("soft bumps or sharp chips", 0.4),
    },
    run(job) {
      if (!job.n("amount")) return;
      const f = frameOf(job), { body } = job, grain = job.n("grain") * f.size, jagged = job.n("jagged");
      body.refine(Math.max(grain / 3.5, f.size / 45), f.mask);
      const g = { ...f, mask: body.mask(job.target.part) }, w = region(job, g, true), n = body.normals().slice(), { p } = body;
      const reach = job.n("amount") * f.size * 1.6;
      for (let i = 0; i < w.length; i++) if (w[i]) {
        const [x, y, z] = [p[i * 3] / grain, p[i * 3 + 1] / grain, p[i * 3 + 2] / grain];
        const d = mix(layered(x, y, z, job.seed), jagged ? chips(x, y, z, job.seed) : 0, jagged) * reach * w[i];
        for (let k = 0; k < 3; k++) p[i * 3 + k] += n[i * 3 + k] * d;
      }
      needPoints(job, w);
      body.touch(w);
    },
  },

  smooth: {
    doc: "Irons out bumps and softens edges. The size stays the same.",
    says: "smoother, softer, worn down, like a pebble, less bumpy, chamfered or bevelled edges",
    where: ["all", "top", "sides", "bottom", "click"],
    params: { amount: strength("how much detail disappears. 1 leaves only the overall form", 0.5) },
    run(job) {
      if (!job.n("amount")) return;
      const f = frameOf(job), { body } = job;
      const edge = f.size / 24;
      body.refine(edge * 1.3, f.mask);
      const g = { ...f, mask: body.mask(job.target.part) }, w = region(job, g, true), before = body.p.slice();
      relax(body, w, Math.round(2 + job.n("amount") * job.n("amount") * 70));
      // Averaging shrinks, most of all where the object is thin. Stretching it back into its old box keeps its size.
      if ((job.target.where ?? "all") === "all") {
        const inside = w.map(v => v > 0.5 ? 1 : 0), { p } = body;
        if (only(inside)) {
          const { min, max } = body.bounds(inside), was = bounds(before, inside);
          for (let k = 0; k < 3; k++) {
            const now = max[k] - min[k], grow = now > 1e-9 ? (was.max[k] - was.min[k]) / now : 1;
            for (let i = 0; i < body.count; i++) if (w[i]) p[i * 3 + k] = mix(p[i * 3 + k], was.min[k] + (p[i * 3 + k] - min[k]) * grow, w[i]);
          }
        }
      }
      needPoints(job, w);
      body.touch(w);
    },
  },

  round: {
    doc: "Pulls the shape towards a ball or egg that fills the same box.",
    says: "rounder, like a ball, less boxy, egg-shaped",
    form: true,
    where: ["all"],
    params: { amount: strength("how round. 1 is a perfect egg", 0.6) },
    run(job) {
      if (!job.n("amount")) return;
      const f = frameOf(job), { body } = job;
      body.refine(f.size / 18, f.mask);
      const mask = body.mask(job.target.part), { p } = body;
      const c = f.min.map((v, k) => (v + f.max[k]) / 2), r = f.min.map((v, k) => (f.max[k] - v) / 2 || 1e-9);
      // On one and the same egg, a box and the lid around it would flicker.
      const amount = Math.min(job.n("amount"), limbsOf(job).length > 1 ? 0.96 : 1);
      for (let i = 0; i < body.count; i++) if (mask[i]) {
        const band = within(job.target, (p[i * 3 + 1] - f.min[1]) / f.height), d = [0, 1, 2].map(k => (p[i * 3 + k] - c[k]) / r[k]), l = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
        if (l > 1e-6) for (let k = 0; k < 3; k++) p[i * 3 + k] = c[k] + d[k] * r[k] * mix(1, 1 / l, amount * band);
      }
      body.touch(mask);
    },
  },

  push: {
    doc: "Pushes a spot in (a dent) or pulls it out (a bump). Normally where the player clicked.",
    says: "a dent here, a bump here, push this in, pull this bit out, a step to climb on",
    where: ["click", "top", "bottom"],
    params: {
      distance: share("outwards. Negative pushes in", -0.5, 0.5, 0.12),
      radius: share("how far around the spot it reaches", 0.05, 1, 0.25),
    },
    run(job) {
      if (!job.n("distance")) return;
      const f = frameOf(job), { body } = job, radius = job.n("radius");
      let { at, facing } = job;
      if (job.target.where !== "click") {
        const up = job.target.where !== "bottom", { p } = body;
        // The highest spot. On a flat top that is the middle of it, not whichever corner comes first.
        const end = up ? f.max[1] : f.min[1], spots: Vec3 = [0, end, 0];
        let n = 0;
        for (let i = 0; i < body.count; i++) if (f.mask[i] && Math.abs(p[i * 3 + 1] - end) < f.height * 0.01) { spots[0] += p[i * 3]; spots[2] += p[i * 3 + 2]; n++; }
        // The job's points are in the asset's space; this one already is upright.
        spot(job, f, [spots[0] / n, end, spots[2] / n], [0, up ? 1 : -1, 0], radius);
        return;
      }
      if (!at || !facing) throw new Error("There is no clicked point");
      spot(job, f, body.local(at), body.local(facing), radius);
    },
  },

  lean: {
    doc: "Tilts the object like a leaning tower. The bottom stays put.",
    says: "lean to the left, tilted, crooked, about to fall over",
    form: true,
    view: true,
    where: ["all"],
    params: {
      angle: { kind: "number", unit: "degrees", min: 0, max: 50, default: 15, step: 1, doc: "how far it leans" },
      towards: { kind: "choice", choices: ["left", "right", "me", "away"], default: "right", doc: "which way, as the player sees it" },
    },
    run(job) {
      if (!job.n("angle")) return;
      const f = frameOf(job), { body } = job;
      body.refine(f.size / 14, f.mask);
      f.mask = body.mask(job.target.part);
      const { p } = body, [s, c] = sincos(job.n("angle")), way = job.s("towards");
      const side = way === "left" || way === "right", sign = way === "left" || way === "me" ? -1 : 1, views = [body.local(job.right), body.local(job.away)];
      // Where one of the two is straight up or down for this copy, both are the sides that it stands with.
      const d: Vec3 = views.every(v => v[0] * v[0] + v[2] * v[2] > 1e-6) ? views[side ? 0 : 1] : side ? [1, 0, 0] : [0, 0, -1];
      const flat = Math.sqrt(d[0] * d[0] + d[2] * d[2]);
      // Only the band tilts. What is above it stays upright and moves along, and so do the parts on top.
      const { above = 0, below = 1 } = job.target, shift = (h: number) => through(job.target, h) * (below - above) * f.height * s / c * sign / flat;
      const lift = job.target.part ? carried(job, f) : undefined, hold = lift?.hangs ? shift(1) : 0;
      for (let i = 0; i < body.count; i++) if (f.mask[i] || lift?.mask[i]) {
        const h = shift((p[i * 3 + 1] - f.min[1]) / f.height) - hold;
        p[i * 3] += d[0] * h; p[i * 3 + 2] += d[2] * h;
      }
      body.touch(lift ? f.mask.map((m, i) => m || lift.mask[i]) : f.mask);
      stiff(job);
    },
  },

  twist: {
    doc: "Turns the top against the bottom, like wringing a cloth.",
    says: "twisted, spiral, corkscrew",
    form: true,
    where: ["all"],
    params: { angle: { kind: "number", unit: "degrees", min: -360, max: 360, default: 90, step: 5, doc: "turn from bottom to top" } },
    run(job) {
      if (!job.n("angle")) return;
      const f = frameOf(job), { body } = job;
      body.refine(f.size / 24, f.mask);
      const mask = body.mask(job.target.part), { p } = body, [cx, cz] = [(f.min[0] + f.max[0]) / 2, (f.min[2] + f.max[2]) / 2];
      for (let i = 0; i < body.count; i++) if (mask[i]) {
        const [s, c] = sincos(job.n("angle") * through(job.target, (p[i * 3 + 1] - f.min[1]) / f.height)), [x, z] = [p[i * 3] - cx, p[i * 3 + 2] - cz];
        p[i * 3] = cx + x * c + z * s; p[i * 3 + 2] = cz - x * s + z * c;
      }
      body.touch(mask);
      stiff(job);
    },
  },

  recolor: {
    doc: "Gives the target a new colour.",
    says: "red, paint it blue, gold colour, change the colour",
    where: ["all", "top", "sides", "bottom", "click"],
    params: { color: { kind: "color", default: "#808080", doc: "the new colour" }, amount: strength("how much of the old colour it replaces", 1) },
    run(job) {
      const to = hexToLinear(job.s("color")), k = job.n("amount");
      if (!k) return;
      paint(job, (now, w) => now.map((v, i) => mix(v, to[i], w * k)) as Vec3, k);
    },
  },

  shade: {
    doc: "Makes the present colours lighter or darker, stronger or paler. The hue stays.",
    says: "darker, brighter, paler, more colourful, washed out",
    where: ["all", "top", "sides", "bottom", "click"],
    params: {
      lightness: { kind: "number", unit: "-1 black, 0 as it is, 1 white", min: -1, max: 1, default: 0, step: 0.01, doc: "lighter or darker" },
      colorfulness: { kind: "number", unit: "-1 grey, 0 as it is, 1 vivid", min: -1, max: 1, default: 0, step: 0.01, doc: "stronger or paler colour" },
    },
    run(job) {
      const l = job.n("lightness"), s = 1 + job.n("colorfulness");
      if (!l && s === 1) return;
      paint(job, (now, w) => {
        const grey = lightness(now);
        return now.map(v => {
          const vivid = Math.max(0, grey + (v - grey) * s);
          // Steps of the root look about equal to the eye, for light and for dark colours.
          const root = Math.sqrt(vivid), next = l < 0 ? root * (1 + l) : root + (1 - Math.min(1, root)) * l;
          return mix(v, next * next, w);
        }) as Vec3;
      }, 0, l > 0 || s > 1);
    },
  },

  finish: {
    doc: "Sets how shiny and how metallic a part or the whole object is.",
    says: "shiny, wet, polished, matte, dull, metallic, like plastic",
    whole: true,
    where: ["all"],
    params: {
      shine: share("0 is chalk, 0.5 is satin, 0.9 is wet or polished", 0, 1, 0.5, 0.01, "0 matte, 1 mirror"),
      metal: share("0 is stone, wood or plastic, 1 is bare metal", 0, 1, 0, 0.05, "0 no, 1 yes"),
    },
    run(job) {
      const names = [...new Set(limbsOf(job).filter(l => l.part.look.shineTextured).map(l => l.part.name))];
      if (names.length) job.warn(`${names.slice(0, 3).join(", ")} ${names.length > 1 ? "have" : "has"} a texture for shine and metal, which can only be weakened, not replaced`);
      for (const limb of limbsOf(job)) {
        // A roughness of exactly 0 would change the material's shader.
        job.body.paint(limb, coat => { coat.look = { ...coat.look, roughness: Math.max(0.02, 1 - job.n("shine")), metalness: job.n("metal") }; });
      }
    },
  },

  cover: {
    doc: "Lays something over the surface in natural patches: moss, snow, rust and so on.",
    says: "mossy, snow on top, rusty, dusty, muddy, overgrown, frozen, burnt",
    where: ["top", "all", "sides", "bottom", "click"],
    params: {
      with: { kind: "choice", choices: Object.keys(COVERS), default: "moss", doc: "what it is" },
      amount: share("how much of the target it covers", 0, 1, 0.7, 0.01, "of the target's surface"),
      patchy: strength("one even layer, or broken into patches", 0.5),
      thickness: share("how far it stands out", 0, 0.1, 0.01, 0.002),
    },
    run: cover,
  },

  glow: {
    doc: "Makes a part or the whole object give off light of its own. It is always on.",
    says: "glowing, lit up, brighter lamp, neon, turn the light off",
    whole: true,
    where: ["all"],
    params: {
      color: { kind: "color", default: "#ffd890", doc: "the light's colour" },
      strength: { kind: "number", unit: "0 off, 1 soft, 5 bright, 20 blinding", min: 0, max: 20, default: 2, step: 0.1, doc: "how bright" },
    },
    run(job) {
      const on = job.n("strength") > 0;
      for (const limb of limbsOf(job)) {
        job.body.paint(limb, coat => { coat.look = { ...coat.look, emissive: on ? hexToLinear(job.s("color")) : [0, 0, 0], glow: on ? job.n("strength") : 1 }; });
      }
    },
  },
  move: {
    doc: "Puts the object somewhere else in the scene, or turns it on the spot. The numbers start from where the game has put it and go by the player's view at the note.",
    says: "put it over there, 2 m to the left, a bit closer to me, higher up, next to the door, turn it around",
    whole: true,
    scene: true,
    where: ["all"],
    params: {
      right: metres("to the player's right. Below 0 is to the left", "Sideways"),
      away: metres("away from the player. Below 0 is closer to them", "Further away"),
      up: metres("higher up. Below 0 is lower", "Higher"),
      turn: { kind: "number", unit: "degrees", min: -360, max: 360, default: 0, step: 1, near: 180, doc: "turned on the spot, counter-clockwise as seen from above", called: "Turned" },
    },
    run() {},
  },
  replace: {
    doc: "Puts parts that were changed in another program in the place of the asset's own. What the steps before it do to their shape no longer shows, and their colours do unless the file has others. The steps after it work on the new parts.",
    says: "", where: ["all"], params: {}, file: true,
    run({ body, file, target, warn }) {
      const shapes = new Map<Limb, Part>();
      // Many programs write a list of colours for the vertices that is white throughout.
      const plain = (c?: Float32Array) => !c || c.every((v, i) => i % 4 === 3 || v > 0.999);
      for (const taken of partsIn(file!)) {
        if (target.part && taken.part !== target.part) continue;
        const { part, primitive, material, look } = taken, limbs = body.limbsOf(part);
        // The asset may have been exported again since, with its materials in another order.
        const likely = material === undefined ? limbs : limbs.filter(l => l.part.look.name === material), limb = likely.find(l => l.part.primitive === primitive) ?? (material !== undefined && likely.length === 1 ? likely[0] : undefined);
        if (!limb) { warn(limbs.length && material !== undefined ? `${part} has other materials in the asset now, so what was taken over for ${material} was left out` : `the asset has no part ${part} any more, so that one was left out`); continue; }
        const shape = rehung(taken, limb.part), keys = limb.part.targets.length;
        // Paint stays on a picture that is another one now. Where there was no picture to paint on, or the whole part had
        // one colour and has another, the picture looks as it does in the other program. Without a picture, paint covers
        // the colours that the game has given to each instance, which no file shows.
        const anew = limb.part.look.textured ? !!look?.color && plain(limb.part.color) && plain(shape?.color) : !!look?.textured;
        if (shape && shape.targets.length !== keys) warn(`${part} has ${keys || "no"} shape key${keys === 1 ? "" : "s"} in the asset now and had ${shape.targets.length || "none"} when it was taken over, so its shape was left out`);
        else if (shape) shapes.set(limb, anew ? { ...shape, paint: undefined } : shape); else if (taken.shape) warn(`${part} hangs on bones that the asset does not have any more, so its shape was left out`);
        if (look) body.paint(limb, coat => {
          // Another colour alone does not switch a light on that a step before has switched off.
          const off = look.glow === undefined && !coat.look.emissive.some(v => v > 0) ? { emissive: coat.look.emissive } : {};
          coat.look = { ...coat.look, ...look, ...off, ...(look.pictures ? { pictures: { ...coat.look.pictures, ...look.pictures } } : {}) };
          if (anew) coat.paint = undefined;
        });
      }
      if (shapes.size) body.replace(shapes);
    },
  },
};

// ------------------------------------------------------------------------------------------------ how they work

const limbsOf = (job: Job) => job.body.limbsOf(job.target.part);

/** Says when an animation will not fit the new shape: joints and hinges stay where the file has them. `bonesFollow`:
 *  the skeleton has grown along, where it has one place to do so. */
function stiff(job: Job, bonesFollow = false) {
  const names = (limbs: Limb[]) => [...new Set(limbs.map(l => l.part.name))].slice(0, 3).join(", "), limbs = limbsOf(job);
  const boned = limbs.filter(l => l.part.bones ? !bonesFollow : l.part.skinned), hinged = job.body.limbs.length > 1 ? limbs.filter(l => l.part.hinged) : [];
  if (boned.length) job.warn(`bones move ${names(boned)}, and they stay where they were, so the animation may bend the new shape in odd places`);
  if (hinged.length) job.warn(`the file's animation moves ${names(hinged)} around a point that stays where it was`);
}

/** `fresh`: how much of the old colour the new one replaces. `more`: it is to be lighter or more colourful. */
function paint(job: Job, colour: (now: Vec3, w: number) => Vec3, fresh: number, more = false) {
  const f = frameOf(job), where = job.target.where ?? "all";
  const partial = where !== "all" || job.target.above !== undefined || job.target.below !== undefined;
  if (partial) { job.body.refine(f.size / 30, f.mask); f.mask = job.body.mask(job.target.part); }
  const w = region(job, f, true, 0.2);
  needPoints(job, w);
  if (more) {
    // The colour is multiplied onto the picture, and it is at most 1.
    const names = new Set(limbsOf(job).filter(l => l.part.look.textured && !l.part.paint).map(l => l.part.name));
    if (names.size) job.warn(`${[...names].slice(0, 3).join(", ")} ${names.size > 1 ? "have" : "has"} a picture texture, which can't get lighter or more colourful than it is`);
  }
  for (const limb of limbsOf(job)) repaint(job, limb, w, colour, fresh);
}

function cover(job: Job) {
  const f = frameOf(job), { body } = job, kind = COVERS[job.s("with")], amount = job.n("amount");
  if (amount === 0) return;
  body.refine(f.size / 24, f.mask);
  const g = { ...f, mask: body.mask(job.target.part) }, w = region(job, g, true, 0.35), { p } = body, n = body.normals().slice();
  needPoints(job, w);
  // Without any noise, every place on a side is as good as the next, and half a cover would be a half-clear one.
  const patchy = Math.max(0.15, job.n("patchy")), scale = 1 / (f.size * 0.16);
  const noise = new Float64Array(body.count), value = new Float64Array(body.count);
  for (let i = 0; i < w.length; i++) if (w[i] > 0) {
    const [x, y, z] = [p[i * 3] * scale, p[i * 3 + 1] * scale, p[i * 3 + 2] * scale];
    noise[i] = layered(x, y, z, job.seed);
    value[i] = w[i] + noise[i] * patchy * 1.5;
  }
  // The level that leaves exactly the wanted share of the target's surface above it.
  const areas = body.areas(), order = Array.from(w.keys()).filter(i => w[i] > 0.05).sort((a, b) => value[b] - value[a]);
  const total = order.reduce((s, i) => s + areas[i], 0);
  let sum = 0, level = 0;
  for (const i of order) if ((sum += areas[i]) >= amount * total) { level = value[i]; break; }
  const soft = 0.06 + 0.14 * patchy, mask = new Float64Array(body.count);
  for (let i = 0; i < w.length; i++) if (w[i] > 0.05) mask[i] = (amount < 1 ? smoothstep(level - soft, level + soft, value[i]) : 1) * smoothstep(0.05, 0.25, w[i]);
  const thickness = job.n("thickness") * f.size;
  const first = hexToLinear(kind.color), second = hexToLinear(kind.second), { sheet } = body, { where } = job.target;
  for (let i = 0; i < w.length; i++) if (mask[i]) {
    // Snow on a sheet rises from the side it lies on.
    const other = sheet?.[i] && (where === "top" && n[i * 3 + 1] < 0 || where === "bottom" && n[i * 3 + 1] > 0);
    const d = thickness * mask[i] * (1 + noise[i] * 0.8) * (other ? -1 : 1);
    for (let k = 0; k < 3; k++) p[i * 3 + k] += n[i * 3 + k] * d;
  }
  if (thickness) body.touch(mask);
  for (const limb of limbsOf(job)) {
    // How much of this very part is covered: a clean one keeps its finish.
    let covered = 0, all = 0;
    for (const i of new Set(limb.point)) if (i !== NO_POINT) { covered += mask[i] * areas[i]; all += areas[i]; }
    if (!covered) continue;
    // The noise belongs to the point, so the pattern runs on across seams and from part to part.
    repaint(job, limb, mask, (now, w, i) => {
      const t = clamp(0.5 + noise[i] * 0.9);
      return now.map((v, c) => mix(v, mix(first[c], second[c], t), w)) as Vec3;
    }, 1);
    const k = covered / all;
    body.paint(limb, coat => { coat.look = { ...coat.look, roughness: mix(coat.look.roughness, kind.roughness, k), metalness: mix(coat.look.metalness, 0, k) }; });
  }
}

/** Levels the clicked spot along the direction it faces. */
function flattenSpot(job: Job, amount: number, depth: number) {
  if (!job.at || !job.facing) throw new Error("There is no clicked point");
  const { body } = job, f = frameOf(job), { p } = body, at = body.local(job.at), d = body.local(job.facing);
  const reach = f.size * Math.max(0.15, depth), w = new Float64Array(body.count);
  const over = (i: number) => (p[i * 3] - at[0]) * d[0] + (p[i * 3 + 1] - at[1]) * d[1] + (p[i * 3 + 2] - at[2]) * d[2];
  for (let i = 0; i < w.length; i++) if (f.mask[i]) {
    const [x, y, z] = [p[i * 3] - at[0], p[i * 3 + 1] - at[1], p[i * 3 + 2] - at[2]];
    // What stands out goes down to the plane. What lies behind it comes up to it, but not the far side of a thin thing.
    w[i] = smoothstep(reach, reach * 0.6, Math.sqrt(x * x + y * y + z * z)) * (over(i) > 0 ? 1 : smoothstep(-0.5, 0, towards(body, i, d)));
    w[i] *= within(job.target, (p[i * 3 + 1] - f.min[1]) / f.height);
  }
  needPoints(job, w);
  for (let i = 0; i < w.length; i++) if (w[i]) {
    const h = over(i) * amount * w[i];
    for (let k = 0; k < 3; k++) p[i * 3 + k] -= d[k] * h;
  }
  body.touch(w);
}

/** A dent or a bump with a soft rim, along the direction the spot faces. */
function spot(job: Job, f: Frame, at: Vec3, d: Vec3, radius: number) {
  const { body } = job, reach = radius * f.size, distance = job.n("distance") * f.size;
  refineAround(job, at, reach * 1.2, reach / 6);
  const mask = body.mask(job.target.part), { p } = body, w = new Float64Array(body.count);
  for (let i = 0; i < w.length; i++) if (mask[i]) {
    const [x, y, z] = [p[i * 3] - at[0], p[i * 3 + 1] - at[1], p[i * 3 + 2] - at[2]];
    const t = Math.min(1, (x * x + y * y + z * z) / (reach * reach));
    // Not the far side of a thin wall.
    w[i] = (1 - t) * (1 - t) * smoothstep(-0.5, 0, towards(body, i, d)) * within(job.target, (p[i * 3 + 1] - f.min[1]) / f.height);
  }
  needPoints(job, w);
  for (let i = 0; i < w.length; i++) if (w[i]) for (let k = 0; k < 3; k++) p[i * 3 + k] += d[k] * distance * w[i];
  body.touch(w);
}

/** Splits the faces that reach into a ball, also a large one whose corners all lie outside. */
function refineAround({ body, target }: Job, at: Vec3, reach: number, longest: number) {
  for (let round = 0; round < 14; round++) {
    const mask = body.mask(target.part), close = new Float64Array(body.count), { p } = body;
    for (const { part: { index }, point } of body.limbsOf(target.part)) for (let t = 0; t < index.length; t += 3) {
      const corners = [point[index[t]], point[index[t + 1]], point[index[t + 2]]];
      const c = [0, 1, 2].map(k => (p[corners[0] * 3 + k] + p[corners[1] * 3 + k] + p[corners[2] * 3 + k]) / 3);
      const from = (x: number, y: number, z: number) => Math.sqrt((x - c[0]) * (x - c[0]) + (y - c[1]) * (y - c[1]) + (z - c[2]) * (z - c[2]));
      const size = Math.max(...corners.map(i => from(p[i * 3], p[i * 3 + 1], p[i * 3 + 2])));
      if (from(at[0], at[1], at[2]) < reach + size) for (const i of corners) close[i] = mask[i];
    }
    if (!body.refine(longest, close, undefined, 1)) return;
  }
}

function bounds(p: Float64Array, mask: ArrayLike<number>) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mask.length; i++) if (mask[i]) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[i * 3 + k]); max[k] = Math.max(max[k], p[i * 3 + k]); }
  return { min, max };
}

/** Moves every point towards the middle of its neighbours, again and again (Laplacian smoothing: Field, "Laplacian Smoothing
 *  and Delaunay Triangulations", 1988). */
function relax(body: Body, w: Float64Array, rounds: number) {
  const { start, list } = body.neighbours();
  let p = body.p, next = new Float64Array(p.length);
  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < w.length; i++) {
      const a = start[i], b = start[i + 1], k = w[i] * 0.6;
      if (!k || a === b) { next[i * 3] = p[i * 3]; next[i * 3 + 1] = p[i * 3 + 1]; next[i * 3 + 2] = p[i * 3 + 2]; continue; }
      let x = 0, y = 0, z = 0;
      for (let e = a; e < b; e++) { const j = list[e] * 3; x += p[j]; y += p[j + 1]; z += p[j + 2]; }
      const d = b - a;
      next[i * 3] = p[i * 3] + (x / d - p[i * 3]) * k;
      next[i * 3 + 1] = p[i * 3 + 1] + (y / d - p[i * 3 + 1]) * k;
      next[i * 3 + 2] = p[i * 3 + 2] + (z / d - p[i * 3 + 2]) * k;
    }
    [p, next] = [next, p];
  }
  body.p = p;
}

/** The parts that a scaled or leaning part carries: everything that rests on it, on something that rests on it, and so on. */
function carried(job: Job, f: Frame): { mask: Float64Array; hangs: boolean } {
  const { body } = job, names = [...new Set(body.limbsOf().map(l => l.part.name))];
  const boxes = new Map(names.map(name => [name, body.bounds(body.mask(name))]));
  const whole = body.bounds(body.mask()), gap = 0.04 * Math.max(...whole.max.map((v, k) => v - whole.min[k]));
  const touches = (a: string, b: string) => {
    const [x, y] = [boxes.get(a)!, boxes.get(b)!];
    return [0, 1, 2].every(k => x.min[k] <= y.max[k] + gap && y.min[k] <= x.max[k] + gap);
  };
  const middle = (n: string) => (boxes.get(n)!.min[1] + boxes.get(n)!.max[1]) / 2;
  const collect = (above: boolean) => {
    const found = new Set([job.target.part!]);
    for (const a of found) for (const b of names) {
      if (!found.has(b) && touches(a, b) && (above ? middle(b) > middle(a) : middle(b) < middle(a))) found.add(b);
    }
    found.delete(job.target.part!);
    return found;
  };
  const up = collect(true), down = collect(false);
  // Hanging: something holds it from above, nothing from below, and it does not stand on the ground.
  const hangs = up.size > 0 && down.size === 0 && f.min[1] > whole.min[1] + gap;
  const mask = new Float64Array(body.count);
  if (!hangs) for (const name of up) for (const [i, m] of body.mask(name).entries()) if (m && !f.mask[i]) mask[i] = 1;
  return { mask, hangs };
}
