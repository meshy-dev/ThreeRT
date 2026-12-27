// An asset in a few lines, for a person or an LLM: its parts with sizes and materials, and what has been edited.
// Everything is measured from the mesh.
import { Body, linearToHex, type Model, type Part, type Vec3 } from "./model.ts";
import type { Step } from "./plan.ts";

const cm = (v: number) => Math.round(v * 100) / 100;
export function partFacts(model: Model, up: Vec3 = [0, 1, 0]) {
  const body = new Body(model);
  body.orient(up);
  if (!model.parts.length) return { size: [0, 0, 0] as Vec3, parts: [] };
  const names = [...new Set(model.parts.map(p => p.name))], whole = body.bounds();
  const height = whole.max[1] - whole.min[1] || 1;
  return {
    size: whole.max.map((v, i) => cm(v - whole.min[i])) as Vec3,
    parts: names.map(name => {
      const parts = body.partsOf(name), { min, max } = body.bounds(parts), { look } = parts[0];
      return { name, size: max.map((v, i) => cm(v - min[i])) as Vec3, from: cm((min[1] - whole.min[1]) / height), to: cm((max[1] - whole.min[1]) / height),
        color: linearToHex(meanColor(parts[0])), roughness: cm(look.roughness), metal: cm(look.metalness), glows: look.emissive.some(v => v > 0) && look.glow > 0, textured: look.textured, shineTextured: parts.some(p => !!p.look.shineTextured),
        painted: parts.some(p => !!p.color), materials: new Set(parts.map(p => p.material)).size, triangles: parts.reduce((n, p) => n + p.index.length / 3, 0) };
    }),
  };
}
function meanColor(p: Part): Vec3 {
  const { color } = p.look, c = p.color;
  if (!c) return color;
  const sum = [0, 0, 0], used = new Set(p.index);
  for (const v of used) for (let k = 0; k < 3; k++) sum[k] += c[v * 4 + k];
  return color.map((v, k) => v * sum[k] / used.size) as Vec3;
}

/** One step the way a plan writes it. */
export const writeStep = ({ id, op, part, values }: Step): Record<string, unknown> => ({ step: id, op, ...(part ? { part } : {}), ...values });

/** Why there is nothing to edit in an asset. */
export const whyNot = (skipped: string[]) => `nothing that can be edited: ${skipped.join(", ") || "no meshes"}`;

export function describe(name: string, facts: ReturnType<typeof partFacts>, skipped: string[], steps: Step[]): string {
  if (!facts.parts.length) return `Object: ${name}, ${whyNot(skipped)}`;
  const lines = [`Object: ${name}, ${facts.size.map(v => v + " m").join(" × ")} (width × height × depth)`, facts.parts.length === 1 ? "It is one part:" : "Parts, from bottom to top:"];
  const shown = [...facts.parts].sort((a, b) => a.from + a.to - b.from - b.to), some = shown.slice(0, 24);
  for (const p of some) {
    lines.push(`- ${p.name}: ${p.from * 100 | 0}% to ${p.to * 100 | 0}% of the height, ${p.color}, ${p.roughness > 0.7 ? "matte" : p.roughness > 0.4 ? "satin" : "shiny"} (shine ${cm(1 - p.roughness)}), ` +
      `${p.metal > 0.5 ? "metal" : "not metal"}${p.glows ? ", glows" : ""}${p.textured ? ", has a picture texture, whose light and dark stay under a new colour" : ""}${p.shineTextured ? ", has a texture for shine that a new shine only weakens" : ""}${p.materials > 1 ? `, the first of ${p.materials} materials, which a step changes all together` : ""}`);
  }
  if (some.length < shown.length) lines.push(`- and ${shown.length - some.length} more parts`);
  lines.push(steps.length ? "Edits so far, in order:" : "Edits so far: none");
  for (const s of steps) lines.push("- " + JSON.stringify(writeStep(s)));
  return lines.join("\n");
}
