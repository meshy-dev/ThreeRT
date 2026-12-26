// An asset in a few lines, for an LLM or a person: parts with sizes and materials, what has been edited, what was
// clicked. Everything is measured from the mesh in code, so it costs no model call.
import { Body, linearToHex, plainToHex, type Model, type Part, type Vec3 } from "./model.ts";
import { OBJECT, applies, evaluate, nameOf, seen, shapes, type Place, type Step } from "./plan.ts";
import { OPERATIONS } from "./ops.ts";
import { inWords } from "./asks.ts";
import { partsIn } from "./parts.ts";
import type { Clicked } from "../game/messages.ts";

const NAMES: [string, number, number, number][] = [
  ["red", 0, 0.75, 0.45], ["orange", 28, 0.8, 0.5], ["yellow", 52, 0.8, 0.55], ["green", 110, 0.5, 0.35], ["turquoise", 175, 0.5, 0.45],
  ["blue", 220, 0.65, 0.45], ["purple", 280, 0.5, 0.45], ["pink", 330, 0.6, 0.65], ["brown", 26, 0.45, 0.28],
];
/** A colour in a word or two. */
export function colorName(hex: string): string {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  const tone = l < 0.12 ? "black" : l > 0.93 ? "white" : undefined, s = d / (1 - Math.abs(2 * l - 1) || 1);
  if (tone || s < 0.1 || d < 0.05) return tone ?? (l < 0.35 ? "dark grey" : l > 0.7 ? "light grey" : "grey");
  const h = (max === r ? (g - b) / d + 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60 % 360;
  let best = "", least = Infinity;
  for (const [name, hue, sat, light] of NAMES) {
    const dh = Math.min(Math.abs(h - hue), 360 - Math.abs(h - hue)) / 40, e = dh * dh + ((s - sat) * 0.6) ** 2 + ((l - light) * 2.2) ** 2;
    if (e < least) { least = e; best = name; }
  }
  return (l < 0.25 ? "dark " : l > 0.72 ? "pale " : s < 0.25 ? "greyish " : "") + best;
}

const cm = (v: number) => Math.round(v * 100) / 100;
/** `plain`: the game shows its colours as the numbers they are. */
export function partFacts(model: Model, up: Vec3 = [0, 1, 0], plain = false) {
  const body = new Body(model);
  body.orient(up);
  const names = [...new Set(model.parts.map(p => p.name))], whole = body.bounds();
  const height = whole.max[1] - whole.min[1] || 1;
  return {
    size: whole.max.map((v, i) => cm(v - whole.min[i])) as Vec3,
    parts: names.map(name => {
      const { min, max } = body.bounds(body.mask(name)), parts = model.parts.filter(p => p.name === name), { look } = parts[0];
      return { name, size: max.map((v, i) => cm(v - min[i])) as Vec3, from: cm((min[1] - whole.min[1]) / height), to: cm((max[1] - whole.min[1]) / height),
        color: (plain ? plainToHex : linearToHex)(meanColor(parts[0])), roughness: cm(look.roughness), metal: cm(look.metalness), glows: look.emissive.some(v => v > 0) && look.glow > 0, textured: look.textured, shineTextured: parts.some(p => !!p.look.shineTextured),
        painted: parts.some(p => !!p.color), triangles: parts.reduce((n, p) => n + p.index.length / 3, 0) };
    }),
  };
}
function meanColor(p: Part): Vec3 {
  const { color } = p.look, c = p.color;
  if (!c) return color;
  const sum = [0, 0, 0], n = c.length / 4;
  for (let i = 0; i < c.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += c[i + k];
  return color.map((v, k) => v * sum[k] / n) as Vec3;
}

/** One step the way a plan writes it, with only the values that matter. */
export function writeStep(s: Step): Record<string, unknown> {
  const { id, op, file, part, where, above, below, values } = s, spec = OPERATIONS[op];
  return { step: id, op, ...(file ? { file: `edits/parts/${file}.glb` } : {}), ...(part ? { part } : {}), ...(where && spec.where.length > 1 ? { where } : {}), ...(above !== undefined ? { above } : {}), ...(below !== undefined ? { below } : {}), ...values };
}

export function describe(opts: { name: string; source: Model; steps: Step[]; place: Place; clicked?: Clicked; brief?: boolean }): string {
  const { name, source, steps, place, clicked } = opts, copy = place.on?.[0] ?? clicked?.copy;
  const now = evaluate(source, steps, copy).model, facts = partFacts(now, place.up, place.plain), mine = steps.filter(s => applies(s, copy));
  const size = clicked?.size ?? facts.size, lines: string[] = [];
  lines.push(`Object: ${name}, ${size.map(v => v + " m").join(" × ")} (width × height × depth)${clicked?.animated ? ", animated with bones" : ""}`);
  lines.push(facts.parts.length === 1 ? "It is one part:" : "Parts, from bottom to top:");
  const shown = [...facts.parts].sort((a, b) => a.from + a.to - b.from - b.to);
  // A file with hundreds of parts: those near the clicked one say enough.
  const at = Math.max(0, shown.findIndex(p => p.name === clicked?.part) - 12), some = shown.slice(at, at + 24);
  for (const p of some) {
    lines.push(`- ${p.name}: ${opts.brief ? "" : `${p.from * 100 | 0}% to ${p.to * 100 | 0}% of the height, `}${colorName(p.color)} ${p.color}, ${p.roughness > 0.7 ? "matte" : p.roughness > 0.4 ? "satin" : "shiny"} (shine ${cm(1 - p.roughness)}), ` +
      `${p.metal > 0.5 ? "metal" : "not metal"}${p.glows ? ", glows" : ""}${p.textured ? ", has a picture texture, whose light and dark stay under a new colour" : ""}${p.shineTextured ? ", has a texture for shine that a new shine only weakens" : ""}`);
  }
  if (some.length < shown.length) lines.push(`- and ${shown.length - some.length} more parts`);
  if (clicked) lines.push(`Clicked: ${clicked.part ?? "it"}, on ${clicked.facing === "top" ? "a surface facing up" : clicked.facing === "bottom" ? "the underside" : "the side"}, ${clicked.height * 100 | 0}% of the way up`);
  if (clicked?.things) lines.push("Can move as one: " + clicked.things.map(t => `${t.name} = ${t.label || (t.name === OBJECT ? name : "")}${t.meshes > 1 ? ` (${t.meshes} meshes together)` : ""}, ${t.size.map(v => v + " m").join(" × ")}`.replace("= ,", "=")).join("; "));
  const { right, away } = place.sight ?? { right: [1, 0, 0], away: [0, 0, -1] }, along = (d: number[], way: Vec3) => d.reduce((sum, v, i) => sum + v * way[i], 0);
  for (const t of clicked?.things ?? []) for (const { by, way, turn } of t.also ?? []) lines.push(`An edit of ${by} has moved ${t.name} already: ${inWords({ right: along(right, way), away: along(away, way), up: way[1] })}${turn ? `, turned by ${turn} degrees` : ""}. It is not in the list of edits. To take it back, move it the other way.`);
  lines.push(mine.length ? "Edits so far, in order:" : "Edits so far: none");
  for (const s of mine) {
    if (!shapes(s)) {
      // As the player sees it from where they are now.
      const what = nameOf(s.thing, place);
      lines.push("- " + JSON.stringify({ ...writeStep(place.sight ? seen(s, place) : s), ...(what && what !== OBJECT ? { what } : {}) }) + (place.things && !what ? " (of another thing than the ones that can move now)" : ""));
      continue;
    }
    const shaped = [...new Set((s.file ? partsIn(s.file) : []).filter(t => t.shape).map(t => t.part))].join(", ");
    lines.push("- " + JSON.stringify(writeStep(s)) + (shaped ? ` (a new shape of ${shaped} from another program. The steps before it don't show on that any more: add a new step instead of changing one of them)` : ""));
  }
  return lines.join("\n");
}
