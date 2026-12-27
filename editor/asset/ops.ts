// The one catalogue of operations. The help, the check of plans and drafts, and what an agent is told are all made from
// this list, so an operation or a range is written down once. Each works on the whole object or on one whole part.
import { covering, hexToLinear, NO_POINT, type Body, type Limb, type Vec3 } from "./model.ts";

export interface NumberParam { kind: "number"; unit: string; min: number; max: number; default: number; doc: string }
export interface ColorParam { kind: "color"; default: string; doc: string }
export type Param = NumberParam | ColorParam;
export type Values = Record<string, number | string>;

export interface Target { /** A part's name. Absent: the whole object. */ part?: string }
/** What an operation gets to work with. `n` and `s` read a value that has been checked and filled in. */
export interface Job {
  body: Body; target: Target;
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
    says: "bigger, twice as tall, wider, fatter, thinner, squash it, longer legs",
    params: { size: times("in every direction"), height: times("up and down only"), width: times("sideways only") },
    run(job) {
      const { body, target } = job, limbs = limbsOf(job), mask = body.mask(target.part), { min, max } = body.bounds(mask), { p } = body;
      const tall = job.n("size") * job.n("height"), wide = job.n("size") * job.n("width"), gain = (tall - 1) * (max[1] - min[1]);
      if (tall === 1 && wide === 1) return;
      const lift = target.part && gain ? carried(job) : undefined;
      // A part that only hangs from something above keeps its upper end in place, any other one its lower end.
      const [cx, cy, cz] = [(min[0] + max[0]) / 2, lift?.hangs ? max[1] : min[1], (min[2] + max[2]) / 2];
      for (let i = 0; i < body.count; i++) {
        if (mask[i]) {
          p[i * 3] = cx + (p[i * 3] - cx) * wide; p[i * 3 + 1] = cy + (p[i * 3 + 1] - cy) * tall; p[i * 3 + 2] = cz + (p[i * 3 + 2] - cz) * wide;
        } else if (lift?.mask[i]) p[i * 3 + 1] += gain;
      }
      body.touch(mask.map((m, i) => m || (lift?.mask[i] ?? 0)));
      body.scaled(limbs, [wide, tall, wide], [cx, cy, cz], !target.part);
      stiff(job);
    },
  },

  recolor: {
    doc: "Gives the target a new colour.",
    says: "red, paint it blue, gold colour, change the colour",
    params: { color: { kind: "color", default: "#808080", doc: "the new colour" }, amount: number("how much of the old colour it replaces", 0, 1, 1, "0 none, 1 full") },
    run(job) {
      const to = hexToLinear(job.s("color")), k = job.n("amount");
      if (k) for (const limb of limbsOf(job)) repaint(limb, now => now.map((v, i) => mix(v, to[i], k)) as Vec3, k);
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
      const l = job.n("lightness"), s = 1 + job.n("colorfulness"), limbs = limbsOf(job);
      if (!l && s === 1) return;
      // The colour is multiplied onto the picture, and it is at most 1. A grey one leaves the picture its hue.
      const which = l > 0 || s !== 1 ? have(limbs.filter(({ part }) => part.look.textured && !part.paint)) : "";
      if (which) job.warn(`${which} a picture texture, which can't get lighter, paler or more colourful this way. recolor covers its colours: a grey with amount 0.5 makes them paler`);
      for (const limb of limbs) repaint(limb, now => {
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
      const limbs = lit(job), which = have(limbs.filter(l => l.part.look.shineTextured));
      if (which) job.warn(`${which} a texture for shine and metal, which can only be weakened, not replaced`);
      // A roughness of exactly 0 would change the material's shader.
      for (const { part } of limbs) part.look = { ...part.look, roughness: Math.max(0.02, 1 - job.n("shine")), metalness: job.n("metal") };
    },
  },

  glow: {
    doc: "Makes a part or the whole object give off light of its own. It is always on.",
    says: "glowing, lit up, brighter lamp, neon, turn the light off",
    params: { color: { kind: "color", default: "#ffd890", doc: "the light's colour" }, strength: number("how bright", 0, 20, 2, "0 off, 1 soft, 5 bright, 20 blinding") },
    run(job) {
      const on = job.n("strength") > 0, limbs = lit(job), which = have(limbs.filter(l => l.part.look.glowTextured));
      if (on && which) job.warn(`${which} a picture for the glow, and what is black in it stays dark`);
      for (const { part } of limbs) part.look = { ...part.look, emissive: on ? hexToLinear(job.s("color")) : [0, 0, 0], glow: on ? job.n("strength") : 1 };
    },
  },
};

const limbsOf = (job: Job) => job.body.limbsOf(job.target.part);
const namesOf = (limbs: Limb[]) => [...new Set(limbs.map(l => l.part.name))];
/** The first few names with their verb, or nothing at all. */
const have = (limbs: Limb[]) => { const names = namesOf(limbs); return names.length ? `${names.slice(0, 3).join(", ")} ${names.length > 1 ? "have" : "has"}` : ""; };

/** Those of the target that can shine and glow. An unlit material shows its colour and nothing else. */
function lit(job: Job) {
  const which = have(limbsOf(job).filter(l => l.part.look.unlit));
  if (which) job.warn(`${which} an unlit material, which shows neither shine nor glow, and stays as it is`);
  return limbsOf(job).filter(l => !l.part.look.unlit);
}

/** Says when an animation will not fit the new size: hinges stay where the file has them, and bones unless all grows. */
function stiff(job: Job) {
  const few = (limbs: Limb[]) => namesOf(limbs).slice(0, 3).join(", "), limbs = limbsOf(job);
  const boned = few(limbs.filter(l => l.part.bones && job.target.part)), hinged = few(limbs.filter(l => l.part.hinged && job.body.limbs.length > 1));
  if (boned) job.warn(`bones move ${boned}, and they stay where they were, so the animation may bend the new shape in odd places`);
  if (hinged) job.warn(`the file's animation moves ${hinged} around a point that stays where it was`);
}

/** Gives a part new colours. The material takes the brightest value per channel and the vertices the rest of it, so vertex
 *  colours stay within 0..1 as glTF wants them. `fresh`: how much of the old colour the new one replaces, also where a
 *  picture has it. */
function repaint(limb: Limb, colour: (now: Vec3) => Vec3, fresh = 0) {
  const { point, part } = limb, count = point.length, base = part.look.color, want = new Float64Array(count * 3), most: Vec3 = [0, 0, 0], c = part.color, was = part.paint;
  limb.painted = true;
  // The paint's own share of what is wanted. The rest is the old colour, as far as it is still there.
  const own = fresh || was ? new Float64Array(count * 3) : undefined, covers = was && covering(was, c);
  for (let v = 0; v < count; v++) {
    if (point[v] === NO_POINT) continue;
    const now: Vec3 = c ? [base[0] * c[v * 4], base[1] * c[v * 4 + 1], base[2] * c[v * 4 + 2]] : base, next = colour(now);
    // Red paint has no green, and black nothing at all. What a lighter one gains there is paint as well.
    const cover = !covers ? 0 : now.some(n => n > 0) ? covers[v] : 1;
    for (let k = 0; k < 3; k++) {
      want[v * 3 + k] = clamp(next[k]);
      most[k] = Math.max(most[k], want[v * 3 + k]);
      const share = was && now[k] ? base[k] * was[v * 3 + k] : 0, more = want[v * 3 + k] - now[k];
      if (own) own[v * 3 + k] = fresh ? clamp(next[k] - (now[k] - share) * (1 - fresh)) : share + more * (more > 0 ? cover : share && share / now[k]);
    }
  }
  part.look = { ...part.look, color: most.map(v => Math.round(v * 1e6) / 1e6) as Vec3 };
  const { color } = part.look;
  if (own) part.paint = Float32Array.from(own, (v, i) => color[i % 3] ? Math.min(1, v / color[i % 3]) : 0);
  if (c) part.color = c.map((alpha, i) => i % 4 === 3 ? alpha : color[i % 4] ? Math.min(1, want[(i >> 2) * 3 + i % 4] / color[i % 4]) : 1);
}

/** The parts that a scaled part carries: everything that rests on it, on something that rests on it, and so on. */
function carried(job: Job): { mask: Float64Array; hangs: boolean } {
  const { body } = job, target = job.target.part!, boxes = new Map(namesOf(body.limbs).map(name => [name, body.bounds(body.mask(name))]));
  const whole = body.bounds(), gap = 0.04 * Math.max(...whole.max.map((v, k) => v - whole.min[k]));
  const collect = (up: 1 | -1) => {
    const found = new Set([target]);
    for (const name of found) for (const [other, b] of boxes) {
      const a = boxes.get(name)!, touches = [0, 1, 2].every(k => a.min[k] <= b.max[k] + gap && b.min[k] <= a.max[k] + gap);
      if (touches && (b.min[1] + b.max[1] - a.min[1] - a.max[1]) * up > 0) found.add(other);
    }
    found.delete(target);
    return found;
  };
  // Hanging: something holds it from above, nothing from below, and it does not stand on the ground.
  const up = collect(1), hangs = up.size > 0 && !collect(-1).size && boxes.get(target)!.min[1] > whole.min[1] + gap, mask = new Float64Array(body.count);
  if (!hangs) for (const name of up) for (const [i, m] of body.mask(name).entries()) mask[i] ||= m;
  return { mask, hangs };
}
