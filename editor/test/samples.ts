// The sample game's files and what the edit tests do with them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlbWriter, readGLB, type TextureInfo } from "../asset/glb.ts";
import { loadModel, saveModel, type Model, type Part } from "../asset/model.ts";
import { applyPlan, evaluate, type Plan } from "../asset/plan.ts";

const { PNG }: any = await import("pngjs" as string);

export const NAMES = ["rock", "lantern", "crate", "mushroom", "sprout"];
export const bytesOf = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "../sample/rock-yard/assets", name + ".glb")));
export const partsOf = (m: Model) => [...new Set(m.parts.map(p => p.name))];
export const raw = (a?: Float32Array | Uint32Array) => a ? Buffer.from(a.buffer, a.byteOffset, a.byteLength) : Buffer.alloc(0);
export const run = (name: string, plan: Plan) => {
  const bytes = bytesOf(name), before = loadModel(bytes), steps = applyPlan([], plan, partsOf(before)), { model: after, warnings } = evaluate(before, steps);
  return { bytes, before, steps, after, warnings, saved: saveModel(bytes, before, after) };
};
/** Where the vertices of a part are in the asset's space, three numbers each. */
export const placesOf = ({ position: p, toAsset: m }: Part) => Array.from(p, (_, i) => { const k = i % 3, v = i - k; return m[k] * p[v] + m[4 + k] * p[v + 1] + m[8 + k] * p[v + 2] + m[12 + k]; });
/** The box around a part, or around all of them. */
export function boxOf(m: Model, name?: string) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of m.parts) if (!name || p.name === name) { const at = placesOf(p); for (const v of p.index) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], at[v * 3 + k]); max[k] = Math.max(max[k], at[v * 3 + k]); } }
  return { min, max };
}

/** A picture with checks of two colours. `edit`: what somebody paints on it. */
export function checks(a: number[], b: number[], size = 64, edit = (_: { data: Uint8Array }) => {}): Uint8Array {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < size * size; i++) png.data.set([...((i >> 3) + (i / size >> 3) & 1 ? a : b), 255], i * 4);
  edit(png);
  return new Uint8Array(PNG.sync.write(png));
}
export type Paint = Uint8Array | ({ bytes: Uint8Array; type?: string; sampler?: Record<string, number> } & Partial<TextureInfo>);
/** The same file with a colour picture on some parts, each of which gets a material of its own. */
export function dressed(bytes: Uint8Array, paint: Record<string, Paint>): Uint8Array {
  const model = loadModel(bytes), w = new GlbWriter(readGLB(bytes)), { json } = w;
  for (const [name, given] of Object.entries(paint)) {
    const p = model.parts.find(p => p.name === name)!, m = structuredClone(json.materials?.[p.material] ?? {}), { bytes, type = "image/png", sampler, ...info } = given instanceof Uint8Array ? { bytes: given } : given;
    const index = (json.textures ??= []).push({ source: w.addPicture(bytes, type), ...(sampler ? { sampler: (json.samplers ??= []).push(sampler) - 1 } : {}) }) - 1;
    (m.pbrMetallicRoughness ??= {}).baseColorTexture = { index, ...info };
    json.meshes![p.mesh].primitives[p.primitive].material = json.materials!.push(m) - 1;
  }
  return w.finish();
}
