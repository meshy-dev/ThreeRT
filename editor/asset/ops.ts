// The one catalogue of operations. The help, the check of plans and drafts, and what an agent is told are all made from
// this list, so an operation or a range is written down once. Each works on the whole object or on one whole part.
import { glows, hexToLinear, type Body, type Bounds, type Part, type Vec3 } from "./model.ts";

/** A value that has no `default` can be missing. The part keeps what it has then. */
interface NumberParam { kind: "number"; unit: string; min: number; max: number; default?: number; doc: string }
interface ColorParam { kind: "color"; default?: string; doc: string }
export type Param = NumberParam | ColorParam;
export type Values = Record<string, number | string>;

export interface Target { /** A part's name. Absent: the whole object. */ part?: string }
/** What an operation gets to work with. `parts`: those of the target. `values`: checked and filled in, and `n` reads a number. */
interface Job {
  body: Body; target: Target; parts: Part[]; values: Values;
  n(name: string): number; warn(message: string): void;
}
/** `upright`: which way is up makes a difference to it. */
interface Operation { doc: string; says: string; upright?: boolean; params: Record<string, Param>; run(job: Job): void }

const number = (doc: string, min: number, max: number, def: number | undefined, unit: string): NumberParam => ({ kind: "number", unit, min, max, default: def, doc });
const times = (doc: string) => number(doc, 0.1, 5, 1, "times its present size");
const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t;
const clamp = (v: number) => Math.min(1, Math.max(0, v));

export const OPERATIONS: Record<string, Operation> = {
  scale: {
    doc: "Makes the whole object or one part bigger or smaller. It keeps standing where it stands, and parts on top of a scaled part move with it. A part that hangs grows downwards. width is both horizontal directions.",
    says: "bigger, twice as tall, wider, fatter, thinner, squash it", upright: true,
    params: { size: times("in every direction"), height: times("up and down only"), width: times("sideways only") },
    run(job) {
      const { body, target, parts } = job, { min, max } = body.bounds(parts);
      const tall = job.n("size") * job.n("height"), wide = job.n("size") * job.n("width"), gain = (tall - 1) * (max[1] - min[1]);
      if (tall === 1 && wide === 1) return;
      const { hangs, moves } = target.part && gain ? carried(job, gain, wide) : { hangs: false, moves: [] };
      // A part that only hangs from something above keeps its upper end in place, any other one its lower end.
      const [x, y, z] = [(min[0] + max[0]) / 2, hangs ? max[1] : min[1], (min[2] + max[2]) / 2];
      body.scaled(parts, [wide, tall, wide], [x * (1 - wide), y * (1 - tall), z * (1 - wide)], !target.part);
      for (const { on, by } of moves) body.scaled(on, [1, 1, 1], [0, by, 0]);
      if (target.part) stiff({ ...job, parts: [...parts, ...moves.flatMap(m => m.on)] });
    },
  },

  recolor: {
    doc: "Gives the target a new colour.",
    says: "red, paint it blue, gold colour, change the colour",
    params: { color: { kind: "color", default: "#808080", doc: "the new colour" }, amount: number("how much of the old colour it replaces", 0, 1, 1, "0 none, 1 full") },
    run(job) {
      const to = hexToLinear(job.values.color as string), k = job.n("amount");
      if (!k) return;
      ownLight(job);
      for (const part of job.parts) repaint(part, now => now.map((v, i) => mix(v, to[i], k)) as Vec3, k);
    },
  },

  shade: {
    doc: "Makes the present colours lighter or darker, stronger or paler. The hue stays.",
    says: "darker, brighter, paler, more colourful, washed out",
    params: {
      lightness: number("lighter or darker", -1, 1, 0, "-1 black, 0 as it is, 1 white"),
      colorfulness: number("stronger or paler colour", -1, 1, 0, "-1 grey, 0 as it is, 1 vivid"),
    },
    run(job) {
      const l = job.n("lightness"), s = 1 + job.n("colorfulness");
      if (!l && s === 1) return;
      ownLight(job);
      // The colour is multiplied onto the picture, and it is at most 1. A grey one leaves the picture its hue.
      if (l > 0 || s !== 1) having(job, bare, "a picture texture, which can't get lighter than the picture is, paler or more colourful this way. recolor covers its colours: a grey makes them paler, and the more so the higher its amount");
      for (const part of job.parts) repaint(part, now => {
        const grey = 0.2126 * now[0] + 0.7152 * now[1] + 0.0722 * now[2];
        return now.map(v => {
          // Steps of the root look about equal to the eye, for light and for dark colours.
          const root = Math.sqrt(Math.max(0, grey + (v - grey) * s)), next = l < 0 ? root * (1 + l) : root + (1 - Math.min(1, root)) * l;
          return next * next;
        }) as Vec3;
      });
    },
  },

  finish: {
    doc: "Sets how shiny and how metallic a part or the whole object is. What is not given stays as it is.",
    says: "shiny, wet, polished, matte, dull, metallic, like plastic",
    params: {
      shine: number("0 is chalk, 0.5 is satin, 0.9 is wet or polished", 0, 1, undefined, "0 matte, 1 mirror"),
      metal: number("0 is stone, wood or plastic, 1 is bare metal", 0, 1, undefined, "0 no, 1 yes"),
    },
    run(all) {
      const job = lit(all), { shine, metal } = job.values as { shine?: number; metal?: number };
      having(job, p => p.look.shineTextured, "a texture for shine and metal, which can only be weakened, not replaced");
      // A roughness of exactly 0 would change the material's shader.
      const roughness = shine === undefined ? {} : { roughness: Math.max(0.02, 1 - shine) };
      for (const part of job.parts) part.look = { ...part.look, ...roughness, metalness: metal ?? part.look.metalness };
    },
  },

  glow: {
    doc: "Makes a part or the whole object give off light of its own. It is always on.",
    says: "glowing, lit up, brighter lamp, neon, turn the light off",
    params: { color: { kind: "color", doc: "the light's colour, #ffd890 for a new one" }, strength: number("how bright, 2 for a new one", 0, 20, undefined, "0 off, 1 soft, 5 bright, 20 blinding") },
    run(all) {
      const job = lit(all), { color, strength } = job.values as { color?: string; strength?: number }, on = strength !== 0;
      if (on) having(job, p => p.look.glowTextured, "a picture for the glow, and what is black in it stays dark");
      for (const part of job.parts) part.look = { ...part.look, glow: on ? strength ?? (glows(part.look) ? part.look.glow : 2) : 1,
        emissive: !on ? [0, 0, 0] : color || !glows(part.look) ? hexToLinear(color ?? "#ffd890") : part.look.emissive };
    },
  },
};

const namesOf = (parts: Part[]) => [...new Set(parts.map(p => p.name))];
const few = (parts: Part[]) => { const names = namesOf(parts); return names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : ""); };
/** Warns that some of the target's parts have something, if any do. */
function having({ parts, warn }: Job, is: (p: Part) => unknown, what: string) {
  const some = parts.filter(is);
  if (some.length) warn(`${few(some)} ${namesOf(some).length > 1 ? "have" : "has"} ${what}`);
}
/** A lamp that is painted red goes on giving yellow light. */
const ownLight = (job: Job) => having(job, ({ look }) => glows(look) && !look.unlit, "a light of its own, which stays as it is. glow changes it");

/** Whether the own colours of a part's picture are still to be seen, beside the paint or without any. */
const bare = ({ look, paint }: Part) => look.textured && (!paint || look.color.some((v, k) => v * (1 - paint[k]) > 1e-3));

/** The job for those parts that can shine and glow. An unlit material shows its colour and nothing else. */
function lit(job: Job): Job {
  having(job, p => p.look.unlit, "an unlit material, which shows neither shine nor glow, and stays as it is");
  return { ...job, parts: job.parts.filter(p => !p.look.unlit) };
}

/** Says when an animation will not fit a part's new size: hinges and bones stay where the file has them. */
function stiff({ body, parts, warn }: Job) {
  // Nobody sees that a hinge is off by a hundredth of the part's own size.
  const off = (p: Part) => { const { min, max } = body.bounds([p]), far = 0.01 * Math.max(...max.map((v, k) => v - min[k])); return p.hinges!.some(([is, to]) => is.some((v, k) => Math.abs(v - to[k]) > far)); };
  const boned = few(parts.filter(p => p.bones)), hinged = few(parts.filter(p => p.hinges?.length && off(p)));
  if (boned) warn(`bones move ${boned}, and they stay where they were, so the animation may bend the new shape in odd places`);
  if (hinged) warn(`the file's animation moves ${hinged} around a point that stays where it was`);
}

/** Gives a part new colours. The material takes the brightest value per channel and the vertices the rest of it, so vertex
 *  colours stay within 0..1 as glTF wants them. `fresh`: how much of the old colour the new one replaces, also where a
 *  picture has it. */
function repaint(part: Part, colour: (now: Vec3) => Vec3, fresh = 0) {
  const { color: c, paint: was, look } = part, base = look.color, want = new Float64Array(c ? c.length / 4 * 3 : 3), old: Vec3 = [0, 0, 0], most: Vec3 = [0, 0, 0];
  // A list can have vertices of other parts as well.
  for (const v of c ? new Set(part.index) : [0]) {
    const now = base.map((b, k) => c ? b * c[v * 4 + k] : b) as Vec3, next = colour(now);
    for (let k = 0; k < 3; k++) { old[k] = Math.max(old[k], now[k]); most[k] = Math.max(most[k], want[v * 3 + k] = clamp(next[k])); }
  }
  const color = most.map(v => Math.round(v * 1e6) / 1e6) as Vec3;
  part.look = { ...look, color };
  if (c) part.color = c.map((alpha, i) => i % 4 === 3 ? alpha : color[i % 4] ? Math.min(1, want[(i >> 2) * 3 + i % 4] / color[i % 4]) : 1);
  if (!look.textured || !fresh && !was) return;
  // The paint is one share for the whole part, the one where its old colours are the lightest. Red paint has no green, and
  // black nothing at all. What a lighter one gains there is paint as well.
  const share = old.map((n, k) => was && n ? base[k] * was[k] : 0), cover = !was ? 0 : old.some(n => n > 0) ? Math.min(1, Math.max(...share.map((s, k) => s && s / old[k]))) : 1;
  const paint = Float32Array.from(colour(old), (next, k) => {
    const more = clamp(next) - old[k], own = fresh ? clamp(next - (old[k] - share[k]) * (1 - fresh)) : share[k] + more * (more > 0 ? cover : share[k] && share[k] / old[k]);
    return color[k] ? Math.min(1, own / color[k]) : 0;
  });
  // Half black is no paint, only less light on the picture. All black is one.
  part.paint = paint.some(v => v) || !color.some(v => v) ? paint : undefined;
}

/** What a scaled part takes along when its upper end goes up by `gain`, and how far. What stands on it goes as far as the
 *  highest top below does: a table's top goes up with the first of its legs that grows, and down with the last one that shrinks.
 *  What else touches these, such as what hangs from them, goes along unless something links it to the ground. */
function carried({ body, target }: Job, gain: number, wide: number) {
  type Box = Bounds & { name: string };
  const all: Box[] = namesOf(body.parts).map(name => ({ name, ...body.bounds(body.partsOf(name)) })), self = all.find(b => b.name === target.part)!;
  const long = (b: Box, k: number) => b.max[k] - b.min[k], gap = 0.04 * Math.max(long(self, 0), long(self, 1), long(self, 2));
  const ground = body.bounds().min[1] + gap, floor = all.filter(b => b.min[1] <= ground), higher = (a: Box, b: Box) => a.min[1] + a.max[1] > b.min[1] + b.max[1] + gap;
  const touch = (a: Box, b: Box) => [0, 1, 2].every(k => a.min[k] <= b.max[k] + gap && b.min[k] <= a.max[k] + gap);
  const over = (a: Box, b: Box) => [0, 2].every(k => Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k]) >= Math.min(long(a, k), long(b, k)) / 10); // not only side by side
  const lower = (a: Box, b: Box) => a.min[1] < b.min[1] && a.max[1] <= b.max[1] + gap;
  // A board between two posts that ends level with them is on them as well.
  const under = (a: Box, b: Box) => lower(a, b) && (over(a, b) || touch(a, b) && b.max[1] <= a.max[1] + gap);
  const around = (a: Box, b: Box) => a.min.every((v, k) => v <= b.min[k] && b.max[k] <= a.max[k]);
  /** Adds to some parts what they take along, until nothing more comes. */
  const spread = (set: Set<Box>, takes: (a: Box, b: Box) => boolean) => { for (const a of set) for (const b of all) if (touch(a, b) && takes(a, b)) set.add(b); return set; };
  const linked = (not: Set<Box>) => spread(new Set(floor.filter(b => !not.has(b))), (_, b) => !not.has(b));
  // Hanging: what starts and ends higher leads to the ground, as a body beside its arm does, and nothing else that touches it.
  // The seat of a swing only hangs from the other rope, so it holds none from below. A thing all around it, as a hill or a
  // shelf in one piece, does. A part that hangs is the same thing upside down.
  const links = [...linked(new Set([self]))].filter(b => touch(b, self) && !around(self, b)), firm = spread(new Set(floor), (a, b) => b !== self && !under(b, a));
  const holds = (b: Box) => !lower(self, b) && (!over(b, self) || around(b, self) || !higher(b, self));
  const hangs = !floor.includes(self) && links.some(a => lower(self, a) && !links.some(b => holds(b) && (firm.has(b) || !firm.has(a))));
  if (hangs) for (const { min, max } of all) [min[1], max[1]] = [-max[1], -min[1]];
  // What starts about as low, as a wall behind a step does, does not stand on it.
  // A leg that has grown up to a board, which other legs hold higher by now, is under it from there on.
  const [x, , z] = [0, 1, 2].map(k => long(self, k) * (wide - 1) / 2), grown: Box = { ...self, min: [self.min[0] - x, self.min[1], self.min[2] - z], max: [self.max[0] + x, self.max[1] + gain, self.max[2] + z] };
  const reached = all.filter(b => b.min[1] > self.max[1] && b.min[1] <= grown.max[1] && over(grown, b) && all.some(a => a !== self && lower(a, b) && over(a, b) && Math.abs(a.max[1] - b.min[1]) <= gap));
  const up = spread(new Set([self, ...reached]), (a, b) => under(a, b) && a.min[1] + long(a, 1) / 3 < b.min[1]), rest = linked(up), moves = new Map([[self, gain]]);
  // What stands within the outline of a thing and below its top, as a pillow before the back of a sofa, is not on that top.
  const sunk = (b: Box, a: Box) => b.min[1] + gap < a.max[1] && [0, 2].every(k => a.min[k] <= b.min[k] && b.max[k] <= a.max[k]);
  for (const b of [...up].sort((a, b) => a.min[1] - b.min[1])) {
    const below = [...up, ...[...rest].filter(a => !sunk(b, a))].filter(a => under(a, b)), by = Math.max(...below.map(a => a.max[1] + (moves.get(a) ?? 0))) - Math.max(...below.map(a => a.max[1]));
    if (by) moves.set(b, by);
  }
  // The scaled part itself takes along what is on its upper half, as the arms of a taller body are.
  for (const [a, by] of moves) for (const b of all) if (!up.has(b) && !rest.has(b) && !moves.has(b) && touch(a, b) && (a !== self || a.min[1] < b.min[1] && higher(b, a))) moves.set(b, by);
  return { hangs, moves: [...moves].slice(1).map(([{ name }, by]) => ({ on: body.partsOf(name), by: hangs ? -by : by })) };
}
