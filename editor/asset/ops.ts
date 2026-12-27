// The one catalogue of operations. The help, the check of plans and drafts, and what an agent is told are all made from
// this list, so an operation or a range is written down once. Each works on the whole object or on one whole part.
import { hexToLinear, type Body, type Bounds, type Part, type Vec3 } from "./model.ts";

export interface NumberParam { kind: "number"; unit: string; min: number; max: number; default: number; doc: string }
export interface ColorParam { kind: "color"; default: string; doc: string }
export type Param = NumberParam | ColorParam;
export type Values = Record<string, number | string>;

export interface Target { /** A part's name. Absent: the whole object. */ part?: string }
/** What an operation gets to work with. `parts`: those of the target. `n` and `s` read a value that has been checked and
 *  filled in. */
export interface Job {
  body: Body; target: Target; parts: Part[];
  n(name: string): number; s(name: string): string; warn(message: string): void;
}
export interface Operation { doc: string; says: string; params: Record<string, Param>; run(job: Job): void }

const number = (doc: string, min: number, max: number, def: number, unit: string): NumberParam => ({ kind: "number", unit, min, max, default: def, doc });
const times = (doc: string) => number(doc, 0.1, 5, 1, "times its present size");
const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t;
const clamp = (v: number) => Math.min(1, Math.max(0, v));

export const OPERATIONS: Record<string, Operation> = {
  scale: {
    doc: "Makes the whole object or one part bigger or smaller. It keeps standing where it stands, and parts on top of a scaled part move with it. width is both horizontal directions.",
    says: "bigger, twice as tall, wider, fatter, thinner, squash it",
    params: { size: times("in every direction"), height: times("up and down only"), width: times("sideways only") },
    run(job) {
      const { body, target, parts } = job, box = body.bounds(parts), { min, max } = box;
      const tall = job.n("size") * job.n("height"), wide = job.n("size") * job.n("width"), gain = (tall - 1) * (max[1] - min[1]);
      if (tall === 1 && wide === 1) return;
      const { on, lift, hangs } = target.part && gain ? carried(job, box, gain) : { on: [], lift: 0, hangs: false };
      // A part that only hangs from something above keeps its upper end in place, any other one its lower end.
      const [x, y, z] = [(min[0] + max[0]) / 2, hangs ? max[1] : min[1], (min[2] + max[2]) / 2];
      body.scaled(parts, [wide, tall, wide], [x * (1 - wide), y * (1 - tall), z * (1 - wide)], !target.part);
      if (lift) body.scaled(on, [1, 1, 1], [0, lift, 0]);
      stiff({ ...job, parts: lift ? [...parts, ...on] : parts });
    },
  },

  recolor: {
    doc: "Gives the target a new colour.",
    says: "red, paint it blue, gold colour, change the colour",
    params: { color: { kind: "color", default: "#808080", doc: "the new colour" }, amount: number("how much of the old colour it replaces", 0, 1, 1, "0 none, 1 full") },
    run(job) {
      const to = hexToLinear(job.s("color")), k = job.n("amount");
      if (k) for (const part of job.parts) repaint(part, now => now.map((v, i) => mix(v, to[i], k)) as Vec3, k);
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
      // The colour is multiplied onto the picture, and it is at most 1. A grey one leaves the picture its hue.
      const which = l > 0 || s !== 1 ? have(job.parts.filter(p => p.look.textured && !p.paint)) : "";
      if (which) job.warn(`${which} a picture texture, which can't get lighter, paler or more colourful this way. recolor covers its colours: a grey with amount 0.5 makes them paler`);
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
    doc: "Sets how shiny and how metallic a part or the whole object is.",
    says: "shiny, wet, polished, matte, dull, metallic, like plastic",
    params: {
      shine: number("0 is chalk, 0.5 is satin, 0.9 is wet or polished", 0, 1, 0.5, "0 matte, 1 mirror"),
      metal: number("0 is stone, wood or plastic, 1 is bare metal", 0, 1, 0, "0 no, 1 yes"),
    },
    run(job) {
      const parts = lit(job), which = have(parts.filter(p => p.look.shineTextured));
      if (which) job.warn(`${which} a texture for shine and metal, which can only be weakened, not replaced`);
      // A roughness of exactly 0 would change the material's shader.
      for (const part of parts) part.look = { ...part.look, roughness: Math.max(0.02, 1 - job.n("shine")), metalness: job.n("metal") };
    },
  },

  glow: {
    doc: "Makes a part or the whole object give off light of its own. It is always on.",
    says: "glowing, lit up, brighter lamp, neon, turn the light off",
    params: { color: { kind: "color", default: "#ffd890", doc: "the light's colour" }, strength: number("how bright", 0, 20, 2, "0 off, 1 soft, 5 bright, 20 blinding") },
    run(job) {
      const on = job.n("strength") > 0, parts = lit(job), which = have(parts.filter(p => p.look.glowTextured));
      if (on && which) job.warn(`${which} a picture for the glow, and what is black in it stays dark`);
      for (const part of parts) part.look = { ...part.look, emissive: on ? hexToLinear(job.s("color")) : [0, 0, 0], glow: on ? job.n("strength") : 1 };
    },
  },
};

const namesOf = (parts: Part[]) => [...new Set(parts.map(p => p.name))];
/** The first few names with their verb, or nothing at all. */
const have = (parts: Part[]) => { const names = namesOf(parts); return names.length ? `${names.slice(0, 3).join(", ")} ${names.length > 1 ? "have" : "has"}` : ""; };

/** Those of the target that can shine and glow. An unlit material shows its colour and nothing else. */
function lit({ parts, warn }: Job) {
  const which = have(parts.filter(p => p.look.unlit));
  if (which) warn(`${which} an unlit material, which shows neither shine nor glow, and stays as it is`);
  return parts.filter(p => !p.look.unlit);
}

/** Says when an animation will not fit the new size: hinges stay where the file has them, and bones unless all grows. */
function stiff({ body, target, parts, warn }: Job) {
  const few = (some: Part[]) => namesOf(some).slice(0, 3).join(", ");
  const boned = few(parts.filter(p => p.bones && target.part)), hinged = few(parts.filter(p => p.hinged && body.parts.length > 1));
  if (boned) warn(`bones move ${boned}, and they stay where they were, so the animation may bend the new shape in odd places`);
  if (hinged) warn(`the file's animation moves ${hinged} around a point that stays where it was`);
  if (!target.part && body.loose.length) warn(`${body.loose.slice(0, 3).join(", ")} ${body.loose.length > 1 ? "are" : "is"} no part and ${body.loose.length > 1 ? "stay" : "stays"} in place, such as a light or an empty node`);
}

/** Gives a part new colours. The material takes the brightest value per channel and the vertices the rest of it, so vertex
 *  colours stay within 0..1 as glTF wants them. `fresh`: how much of the old colour the new one replaces, also where a
 *  picture has it. */
function repaint(part: Part, colour: (now: Vec3) => Vec3, fresh = 0) {
  const { color: c, paint: was, look } = part, base = look.color, count = c ? c.length / 4 : 1, want = new Float64Array(count * 3), most: Vec3 = [0, 0, 0];
  // The paint's own share of what is wanted. The rest is the old colour, as far as it is still there.
  const own = look.textured && (fresh || was) ? new Float64Array(count * 3) : undefined;
  // A list can have vertices of other parts as well.
  for (const v of c ? new Set(part.index) : [0]) {
    const now = base.map((b, k) => c ? b * c[v * 4 + k] : b) as Vec3, share = now.map((n, k) => was && n ? base[k] * was[v * 3 + k] : 0), next = colour(now);
    // Red paint has no green, and black nothing at all. What a lighter one gains there is paint as well.
    const cover = !was ? 0 : now.some(n => n > 0) ? Math.min(1, Math.max(...share.map((s, k) => s && s / now[k]))) : 1;
    for (let k = 0; k < 3; k++) {
      const to = want[v * 3 + k] = clamp(next[k]), more = to - now[k];
      most[k] = Math.max(most[k], to);
      if (own) own[v * 3 + k] = fresh ? clamp(next[k] - (now[k] - share[k]) * (1 - fresh)) : share[k] + more * (more > 0 ? cover : share[k] && share[k] / now[k]);
    }
  }
  const color = most.map(v => Math.round(v * 1e6) / 1e6) as Vec3;
  part.look = { ...look, color };
  if (own) part.paint = Float32Array.from(own, (v, i) => color[i % 3] ? Math.min(1, v / color[i % 3]) : 0);
  if (c) part.color = c.map((alpha, i) => i % 4 === 3 ? alpha : color[i % 4] ? Math.min(1, want[(i >> 2) * 3 + i % 4] / color[i % 4]) : 1);
}

/** The parts that a scaled part carries: everything that rests on it, on something that rests on it, and so on, with what
 *  hangs from these. `lift`: how far. A table's top goes up with the first of its legs that grows, and down with the last one
 *  that shrinks. */
function carried({ body, target }: Job, { min, max }: Bounds, gain: number): { on: Part[]; lift: number; hangs: boolean } {
  const boxes = new Map(namesOf(body.parts).map(name => [name, body.bounds(body.partsOf(name))])), all = [...boxes], ground = body.bounds().min[1], gap = 0.04 * Math.max(...max.map((v, k) => v - min[k]));
  const touch = (a: Bounds, b: Bounds) => [0, 1, 2].every(k => a.min[k] <= b.max[k] + gap && b.min[k] <= a.max[k] + gap), below = (a: Bounds, b: Bounds) => touch(a, b) && a.min[1] + a.max[1] < b.min[1] + b.max[1];
  // What stands on the same ground, as a wall behind a step does, does not rest on it.
  const holds = (a: Bounds, b: Bounds) => below(a, b) && a.min[1] + Math.min(gap, (a.max[1] - a.min[1]) / 2) < b.min[1];
  /** Adds to a set what one of its parts takes along, until nothing more comes. */
  const spread = (set: Set<string>, takes: (a: Bounds, b: Bounds) => boolean, not: Set<string>) => { for (const name of set) for (const [other, b] of all) if (!not.has(other) && takes(boxes.get(name)!, b)) set.add(other); };
  const self = new Set([target.part!]), up = new Set(self);
  spread(up, holds, new Set());
  up.delete(target.part!);
  // Hanging: something holds it from above, nothing from below, and it does not stand on the ground.
  const hangs = up.size > 0 && min[1] > ground + gap && !all.some(([, a]) => below(a, { min, max }));
  // The lamp under an arm goes along with the arm, unless something else links it to the ground.
  const other = new Set([...self, ...up]), rest = new Set(all.filter(([name, b]) => !other.has(name) && b.min[1] <= ground + gap).map(([name]) => name));
  spread(rest, touch, other);
  spread(up, touch, new Set([...self, ...rest]));
  const held = Math.max(...[...rest].map(name => boxes.get(name)!).filter(a => [...up].some(o => holds(a, boxes.get(o)!))).map(a => a.max[1]));
  return { on: hangs ? [] : body.parts.filter(p => up.has(p.name)), lift: Math.max(held, max[1] + gain) - Math.max(held, max[1]), hangs };
}
