// The sample game's files and what the edit tests do with them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Body, loadModel, move, normalize, saveModel, turn, type Model, type Vec3 } from "../src/edit-model.ts";
import { OPERATIONS } from "../src/edit-ops.ts";
import { applyPlan, evaluate, type Place, type Plan } from "../src/edit-plan.ts";

export const NAMES = ["rock", "lantern", "crate", "mushroom", "sprout"];
export const bytesOf = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "../live-edit/sample/rock-yard/assets", name + ".glb")));
export const partsOf = (m: Model) => [...new Set(m.parts.map(p => p.name))];
/** A click on the side of an object, as the game would report it. */
export function click(m: Model): Place {
  const p = m.parts.at(-1)!, t = p.index.length / 6 | 0, [a, b, c] = [0, 1, 2].map(k => { const v = p.index[t * 3 + k] * 3; return [p.position[v], p.position[v + 1], p.position[v + 2]]; });
  const at = move(p.toAsset, [0, 1, 2].map(j => (a[j] + b[j] + c[j]) / 3) as Vec3), u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k]);
  const facing = normalize(turn(p.toAsset, [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]));
  return { at, facing, up: [0, 1, 0], right: [1, 0, 0], away: [0, 0, -1] };
}
export const raw = (a?: Float32Array | Uint32Array) => a ? Buffer.from(a.buffer, a.byteOffset, a.byteLength) : Buffer.alloc(0);
/** Whether two models are the same, bit for bit. */
const same = (a: Model, b: Model) => a.parts.every((p, i) => { const q = b.parts[i]; return p === q || (["position", "normal", "color", "index"] as const).every(k => raw(p[k]).equals(raw(q[k]))) && JSON.stringify(p.look) === JSON.stringify(q.look); });
export const run = (name: string, plan: Plan, place?: Place) => {
  const bytes = bytesOf(name), before = loadModel(bytes), steps = applyPlan([], plan, partsOf(before), place ?? click(before));
  const { model: after, warnings } = evaluate(before, steps);
  return { bytes, before, steps, after, warnings, saved: saveModel(bytes, before, after, { version: 1 }) };
};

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
      // The same steps again, and on top of a kept state, as a slider does it.
      const cache = {}, twice = [...steps, ...applyPlan(steps, { add: [{ op: "scale", height: 1.1 }] }, partsOf(before)).slice(steps.length)];
      const fresh = evaluate(before, twice).model;
      for (const _ of [1, 2]) assert.ok(same(evaluate(before, twice, undefined, cache).model, fresh), what + " differs from a kept state");
    }
  }
}); };
