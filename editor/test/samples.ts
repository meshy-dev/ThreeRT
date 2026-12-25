// The sample game's files and what the edit tests do with them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GlbWriter, readGLB, type Gltf, type TextureInfo } from "../asset/glb.ts";
import { Body, invert, loadModel, move, multiply, normalize, saveModel, through, turn, writeSurface, type Model, type Part, type Vec3 } from "../asset/model.ts";
import { OPERATIONS } from "../asset/ops.ts";
import type { Slot } from "../asset/pictures.ts";
import { applyPlan, evaluate, type Place, type Plan } from "../asset/plan.ts";

const { PNG }: any = await import("pngjs" as string);

export const NAMES = ["rock", "lantern", "crate", "mushroom", "sprout"];
export const bytesOf = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "../sample/rock-yard/assets", name + ".glb")));
export const partsOf = (m: Model) => [...new Set(m.parts.map(p => p.name))];
/** A click on the side of an object, as the game would report it. */
export function click(m: Model): Place {
  const p = m.parts.at(-1)!, t = p.index.length / 6 | 0, [a, b, c] = [0, 1, 2].map(k => { const v = p.index[t * 3 + k] * 3; return [p.position[v], p.position[v + 1], p.position[v + 2]]; });
  const at = move(p.toAsset, [0, 1, 2].map(j => (a[j] + b[j] + c[j]) / 3) as Vec3), u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k]);
  const facing = normalize(turn(p.toAsset, [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]));
  return { at, facing, up: [0, 1, 0], right: [1, 0, 0], away: [0, 0, -1] };
}
/** How much of the colour of each vertex is paint that covers a picture, from 0 to 1. */
export const covers = ({ paint, color }: Part) => paint && Array.from({ length: paint.length / 3 }, (_, v) => Math.max(...[0, 1, 2].map(k => { const all = color ? color[v * 4 + k] : 1; return all && paint[v * 3 + k] / all; })));
export const raw = (a?: Float32Array | Uint32Array) => a ? Buffer.from(a.buffer, a.byteOffset, a.byteLength) : Buffer.alloc(0);
/** Whether two models are the same, bit for bit. */
const same = (a: Model, b: Model) => a.parts.every((p, i) => { const q = b.parts[i]; return p === q || (["position", "normal", "color", "index"] as const).every(k => raw(p[k]).equals(raw(q[k]))) && JSON.stringify(p.look) === JSON.stringify(q.look); });
export const run = (name: string, plan: Plan, place?: Place) => {
  const bytes = bytesOf(name), before = loadModel(bytes), steps = applyPlan([], plan, partsOf(before), place ?? click(before));
  const { model: after, warnings } = evaluate(before, steps);
  return { bytes, before, steps, after, warnings, saved: saveModel(bytes, before, after, { version: 1 }) };
};

/** What another program makes of a file without bones: the same parts in another order, in its own way of writing, and
 *  nothing that is no shape and no material. `change`: what it does to a part, `null` for one that it leaves out. `by`:
 *  how every node stands now. The vertices make up for it, so that nothing has moved. */
export function elsewhere(bytes: Uint8Array, change: (p: Part) => Partial<Part> | null | void = () => {}, by?: number[]): Uint8Array {
  const w = new GlbWriter({ json: { asset: { version: "2.0", generator: "Another program" }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: [] } as Gltf, bin: new Uint8Array(0), extra: [] });
  for (const p of loadModel(bytes).parts.toReversed()) {
    const news = change(p);
    if (news === null) continue;
    let part: Part = { ...p, ...news };
    if (by) part = { ...part, ...through(part, multiply(invert(by), part.toAsset)), toAsset: by };
    const { color, alpha, roughness, metalness, emissive, glow, textured, name } = part.look, primitive = { attributes: {}, ...(part.material < 0 ? {} : { material: w.json.materials!.length }), ...(part.targets.length ? { targets: part.targets.map(() => ({})) } : {}) };
    if (part.material >= 0) w.json.materials!.push({ name, pbrMetallicRoughness: { baseColorFactor: [...color, alpha], roughnessFactor: roughness, metallicFactor: metalness, ...(textured ? { baseColorTexture: { index: 0 } } : {}) },
      emissiveFactor: emissive, ...(glow === 1 ? {} : { extensions: { KHR_materials_emissive_strength: { emissiveStrength: glow } } }) });
    writeSurface(w, primitive, part, {});
    w.json.scenes![0].nodes!.push(w.json.nodes!.push({ name: part.name, mesh: w.json.meshes!.push({ primitives: [primitive] }) - 1, matrix: part.toAsset }) - 1);
  }
  return w.finish();
}
/** A picture with checks of two colours. `edit`: what somebody paints on it. */
export function checks(a: number[], b: number[], size = 64, edit = (_: { data: Uint8Array }) => {}): Uint8Array {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < size * size; i++) png.data.set([...((i >> 3) + (i / size >> 3) & 1 ? a : b), 255], i * 4);
  edit(png);
  return new Uint8Array(PNG.sync.write(png));
}
export type Paint = Partial<Record<Slot, Uint8Array | ({ bytes: Uint8Array; type?: string; sampler?: Record<string, number> } & Partial<TextureInfo>)>>;
/** The same file with pictures on some parts, each of which gets a material of its own. */
export function dressed(bytes: Uint8Array, paint: Record<string, Paint>): Uint8Array {
  const model = loadModel(bytes), w = new GlbWriter(readGLB(bytes)), { json } = w;
  for (const [name, pictures] of Object.entries(paint)) {
    const p = model.parts.find(p => p.name === name)!, m = structuredClone(json.materials?.[p.material] ?? {}), pbr = m.pbrMetallicRoughness ??= {};
    for (const [slot, given] of Object.entries(pictures) as [Slot, Paint[Slot]][]) {
      const { bytes, type = "image/png", sampler, ...info } = given instanceof Uint8Array ? { bytes: given } : given!, source = w.addPicture(bytes, type);
      const index = (json.textures ??= []).push({ source, ...(sampler ? { sampler: (json.samplers ??= []).push(sampler) - 1 } : {}) }) - 1, use = { index, ...info };
      if (slot === "color") pbr.baseColorTexture = use; else if (slot === "shine") pbr.metallicRoughnessTexture = use; else m[({ bumps: "normalTexture", shade: "occlusionTexture", glow: "emissiveTexture" } as const)[slot]] = use;
    }
    json.meshes![p.mesh].primitives[p.primitive].material = json.materials!.push(m) - 1;
  }
  return w.finish();
}
/** A part with a small roof on top of it, a sheet with two sides: six more vertices and two more triangles than it had. */
export function roofed(p: Part, high = 0.3): Partial<Part> {
  let top = 0;
  for (let i = 0; i < p.position.length; i += 3) if (p.position[i + 1] > p.position[top + 1]) top = i;
  const n = p.position.length / 3, at = [...p.position.subarray(top, top + 3)], more = [at[0], at[1] + high, at[2], at[0] + 0.1, at[1], at[2], at[0], at[1], at[2] + 0.1], side = normalize([-high, -0.1, -high]);
  const grow = (a: Float32Array, size: number) => Float32Array.from([...a, ...Array.from({ length: 6 }, () => [...a.subarray(top / 3 * size, top / 3 * size + size)]).flat()]);
  return { position: Float32Array.from([...p.position, ...more, ...more]), normal: Float32Array.from([...p.normal, ...Array.from({ length: 6 }, (_, i) => side.map(v => i < 3 ? v : -v)).flat()]), index: Uint32Array.from([...p.index, n, n + 1, n + 2, n + 3, n + 5, n + 4]),
    ...(p.tangent ? { tangent: grow(p.tangent, 4) } : {}), ...(p.color ? { color: grow(p.color, 4) } : {}), ...(p.paint ? { paint: grow(p.paint, 3) } : {}), rest: p.rest.map(r => ({ ...r, array: grow(r.array, r.size) })) };
}

/** How often an edge has only one triangle, with vertices on one spot taken as one. Zero for a closed surface. */
function openEdges(m: Model, part: string) {
  const body = new Body({ ...m, parts: m.parts.filter(p => p.name === part) }), edges = new Map<string, number>();
  for (const { part: p, point } of body.limbsOf()) for (let t = 0; t < p.index.length; t += 3) {
    const c = [0, 1, 2].map(k => point[p.index[t + k]]);
    if (new Set(c).size < 3) continue;
    for (let k = 0; k < 3; k++) { const e = [c[k], c[(k + 1) % 3]].sort((x, y) => x - y).join(); edges.set(e, (edges.get(e) ?? 0) + 1); }
  }
  return [...edges.values()].filter(n => n === 1).length;
}

/** Runs operations on every object in every place they offer, with common and with extreme values. */
export const everywhere = (ops: string[]) => { for (const op of ops) test(`${op} works on every sample object, in every place it offers`, () => {
  const spec = OPERATIONS[op];
  for (const name of NAMES) for (const where of spec.where) {
    const extreme = Object.fromEntries(Object.entries(spec.params).filter(([, p]) => p.kind === "number").map(([k, p]) => [k, (p as { max: number }).max]));
    const some = op === "scale" ? { size: 1.3 } : op === "taper" ? { top: 0.4 } : op === "shade" ? { lightness: -0.4 } : op === "recolor" ? { color: "#aa3311" } : {};
    for (const values of [some, extreme]) {
      const { before, after, warnings, steps } = run(name, { add: [{ op, where, ...values }] });
      const what = `${op} ${where} on ${name} ${JSON.stringify(values)}`;
      assert.deepEqual(warnings.filter(w => !/nothing lies|the animation may bend/.test(w.message)), [], what);
      assert.ok(!same(after, before), what + " changed nothing");
      for (const [i, p] of after.parts.entries()) {
        for (const list of [p.position, p.normal, p.color ?? []]) for (const v of list) if (!Number.isFinite(v)) assert.fail(what + " made a number that is none");
        for (const v of p.color ?? []) if (v < 0 || v > 1) assert.fail(what + ": a colour out of range");
        for (const v of p.index) if (v >= p.position.length / 3) assert.fail(what + ": an index out of range");
        assert.ok(openEdges(after, p.name) <= openEdges(before, before.parts[i].name), what + " tore the surface");
        for (const w of p.rest.filter(r => r.name === "WEIGHTS_0")) for (let v = 0; v < w.array.length; v += 4) {
          const s = w.array[v] + w.array[v + 1] + w.array[v + 2] + w.array[v + 3];
          if (Math.abs(s - 1) > 1e-3) assert.fail(`${what}: bone weights add up to ${s}`);
        }
      }
      assert.ok(same(evaluate(before, steps).model, after), what + " differs the second time");
    }
  }
}); };
