// The edit engine on the sample game's files: what an edit may change in a GLB, and what every operation must keep.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readGLB, writeGLB, type Glb } from "../src/edit-glb.ts";
import { Body, loadModel, move, normalize, saveModel, turn, type Model, type Vec3 } from "../src/edit-model.ts";
import { OPERATIONS } from "../src/edit-ops.ts";
import { applyPlan, evaluate, PlanError, slidersFor, type Plan, type Place, type Step } from "../src/edit-plan.ts";

const NAMES = ["rock", "lantern", "crate", "mushroom", "sprout"];
const bytesOf = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "../live-edit/sample/rock-yard/assets", name + ".glb")));
const partsOf = (m: Model) => [...new Set(m.parts.map(p => p.name))];
/** A click on the side of an object, as the game would report it. */
function click(m: Model): Place {
  const p = m.parts.at(-1)!, t = p.index.length / 6 | 0, [a, b, c] = [0, 1, 2].map(k => { const v = p.index[t * 3 + k] * 3; return [p.position[v], p.position[v + 1], p.position[v + 2]]; });
  const at = move(p.toAsset, [0, 1, 2].map(j => (a[j] + b[j] + c[j]) / 3) as Vec3), u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k]);
  const facing = normalize(turn(p.toAsset, [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]));
  return { at, facing, up: [0, 1, 0], right: [1, 0, 0], away: [0, 0, -1] };
}
const raw = (a?: Float32Array | Uint32Array) => a ? Buffer.from(a.buffer, a.byteOffset, a.byteLength) : Buffer.alloc(0);
/** Whether two models are the same, bit for bit. */
const same = (a: Model, b: Model) => a.parts.every((p, i) => { const q = b.parts[i]; return p === q || (["position", "normal", "color", "index"] as const).every(k => raw(p[k]).equals(raw(q[k]))) && JSON.stringify(p.look) === JSON.stringify(q.look); });
const run = (name: string, plan: Plan, place?: Place) => {
  const bytes = bytesOf(name), before = loadModel(bytes), steps = applyPlan([], plan, partsOf(before), place ?? click(before));
  const { model: after, warnings } = evaluate(before, steps);
  return { bytes, before, steps, after, warnings, saved: saveModel(bytes, before, after, { version: 1 }) };
};

test("an edited file keeps everything the edit does not mention", () => {
  const jobs: [string, Plan, string[]][] = [
    // The post stands on the base with a ring of points that both share. They stay joined, so no gap opens.
    ["lantern", { add: [{ op: "roughen", part: "Post", amount: 0.03 }] }, ["Post", "Base", "Lamp"]],
    ["crate", { add: [{ op: "recolor", part: "Lid", color: "#203070" }] }, ["Lid"]],
    ["sprout", { add: [{ op: "cover", with: "snow", where: "top" }, { op: "scale", width: 1.4 }] }, ["Sprout"]],
    ["mushroom", { add: [{ op: "finish", part: "Cap", shine: 0.8 }] }, ["Cap"]],
  ];
  for (const [name, plan, touched] of jobs) {
    // With a chunk, an extension and extras that no editor has heard of.
    const plain = readGLB(bytesOf(name));
    plain.json.extensionsUsed = [...plain.json.extensionsUsed ?? [], "ACME_secret"];
    plain.json.extensions = { ACME_secret: { deep: [1, { two: 3 }] } };
    plain.json.nodes![0] = { ...plain.json.nodes![0], extras: { tag: "keep me" } } as (typeof plain.json.nodes & object)[number];
    const source = writeGLB({ ...plain, extra: [{ type: 0x41524c58, data: new Uint8Array([9, 8, 7, 6, 5]) }] });
    const before = loadModel(source), after = evaluate(before, applyPlan([], plan, partsOf(before), {})).model;
    const a = readGLB(source), b = readGLB(saveModel(source, before, after, { version: 1 }));
    assert.deepEqual(b.bin.subarray(0, a.bin.length), a.bin, name + ": the old binary data");
    assert.deepEqual([...b.extra[0].data.subarray(0, 5)], [9, 8, 7, 6, 5], name + ": an unknown chunk");
    const skip = new Set(["accessors", "bufferViews", "buffers", "meshes", "materials", "asset", "extensionsUsed"]);
    for (const key of Object.keys(a.json)) if (!skip.has(key)) assert.deepEqual(b.json[key], a.json[key], `${name}: ${key}`);
    for (const key of ["accessors", "bufferViews"] as const) assert.deepEqual(b.json[key]!.slice(0, a.json[key]!.length), a.json[key], `${name}: ${key}`);
    for (const e of a.json.extensionsUsed!) assert.ok(b.json.extensionsUsed!.includes(e));
    for (const [i, node] of a.json.nodes!.entries()) {
      if (node.mesh === undefined || touched.includes(node.name!)) continue;
      assert.deepEqual(b.json.meshes![b.json.nodes![i].mesh!], a.json.meshes![node.mesh], `${name}: the mesh of ${node.name}`);
      const m = a.json.meshes![node.mesh].primitives[0].material!;
      assert.deepEqual(b.json.materials![m], a.json.materials![m], `${name}: the material of ${node.name}`);
    }
    // Attributes the edit has no business with are still there, one value per vertex.
    for (const i of a.json.nodes!.keys()) {
      const was = a.json.nodes![i].mesh, now = b.json.nodes![i].mesh;
      if (was === undefined) continue;
      const [p, q] = [a.json.meshes![was].primitives[0], b.json.meshes![now!].primitives[0]];
      for (const key of Object.keys(p.attributes)) assert.ok(q.attributes[key] !== undefined, `${name}: ${key}`);
      assert.equal(new Set(Object.values(q.attributes).map(k => b.json.accessors![k].count)).size, 1);
    }
  }
});

test("a saved edit loads as the model that was saved", () => {
  for (const name of NAMES) {
    const { after, saved } = run(name, { add: [{ op: "roughen", amount: 0.05 }, { op: "cover", with: "moss" }, { op: "finish", shine: 0.7 }] }), again = loadModel(saved);
    for (const [i, p] of after.parts.entries()) {
      const q = again.parts[i];
      for (const k of ["position", "normal", "index"] as const) assert.ok(raw(q[k]).equals(raw(p[k])), `${name} ${k}`);
      assert.ok(Math.abs(q.look.roughness - p.look.roughness) < 1e-6);
      assert.equal(!!q.color, !!p.color);
      assert.ok((p.color ?? []).every((v, k) => Math.abs(v - q.color![k]) < 1 / 200), "colours");
    }
  }
});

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

for (const [op, spec] of Object.entries(OPERATIONS)) test(`${op} works on every sample object, in every place it offers`, () => {
  for (const name of NAMES) for (const where of spec.where) {
    const extreme = Object.fromEntries(Object.entries(spec.params).filter(([, p]) => p.kind === "number").map(([k, p]) => [k, (p as { max: number }).max]));
    const some = op === "scale" ? { size: 1.3 } : op === "taper" ? { top: 0.4 } : op === "shade" ? { lightness: -0.4 } : op === "recolor" ? { color: "#aa3311" } : {};
    for (const values of [some, extreme]) {
      const { before, after, warnings, steps } = run(name, { add: [{ op, where, ...values }] });
      const what = `${op} ${where} on ${name} ${JSON.stringify(values)}`;
      assert.deepEqual(warnings.filter(w => !/nothing lies/.test(w.message)), [], what);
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
});

test("a refusal names the step, the value and what is allowed, and its example passes", () => {
  const model = loadModel(bytesOf("lantern")), parts = partsOf(model), place = click(model);
  const bad: [Record<string, unknown>, string, RegExp][] = [
    [{ op: "flaten" }, "op", /flatten/], [{ op: "flatten", amount: 3 }, "amount", /0 to 1/], [{ op: "flatten", where: "sides" }, "where", /top, bottom, click/],
    [{ op: "scale", part: "Roof" }, "part", /Cap/], [{ op: "cover", with: "lava" }, "with", /moss/], [{ op: "recolor", color: "green" }, "color", /#/],
    [{ op: "smooth", strength: 1 }, "strength", /amount/], [{ op: "shade", lightness: "dark" }, "lightness", /-1 to 1/], [{ op: "scale", above: 0.7, below: 0.2 }, "above", /0\.3/],
  ];
  for (const [written, field, allowed] of bad) {
    try { applyPlan([], { add: [{ op: "finish" }, written as { op: string }] }, parts, place); assert.fail("accepted " + JSON.stringify(written)); } catch (e) {
      assert.ok(e instanceof PlanError, String(e));
      const [p] = e.problems;
      assert.equal(p.field, field); assert.match(p.step, /^step 2/); assert.match(p.allowed!, allowed);
      assert.ok(p.message.includes(field) || p.message.includes(String(written[field])), p.message);
      if (p.example) assert.doesNotThrow(() => applyPlan([], { add: [p.example as { op: string }] }, parts, place), JSON.stringify(p.example));
    }
  }
  const steps = applyPlan([], { add: [{ op: "flatten" }] }, parts);
  assert.throws(() => applyPlan(steps, { change: [{ step: "flatten9", amount: 1 }] }, parts), /flatten9.*Allowed: flatten1/s);
  assert.throws(() => applyPlan(steps, { remove: ["moss1"] }, parts), /no step "moss1"/);
  assert.throws(() => applyPlan([], { add: [{ op: "push" }] }, parts, {}), /push/);
  assert.equal(steps.length, 1);
});

test("one bad step means no step at all", () => {
  const model = loadModel(bytesOf("rock")), steps = applyPlan([], { add: [{ op: "flatten" }] }, partsOf(model)), copy = structuredClone(steps);
  assert.throws(() => applyPlan(steps, { remove: ["flatten1"], add: [{ op: "smooth" }, { op: "smooth", amount: 7 }] }, partsOf(model)), PlanError);
  assert.deepEqual(steps, copy);
});

test("every plan gets sliders that exist", () => {
  const model = loadModel(bytesOf("rock"));
  for (const sliders of [undefined, [{ step: "1", param: "depth", label: "How flat" }], [{ step: "9", param: "x", label: "y" }]]) {
    const plan: Plan = { add: [{ op: "flatten" }, { op: "cover" }], sliders }, steps = applyPlan([], plan, partsOf(model)), out = slidersFor(steps, [], plan);
    assert.ok(out.length >= 1 && out.length <= 5);
    for (const s of out) assert.equal(OPERATIONS[steps.find(x => x.id === s.step)!.op].params[s.param].kind, "number");
  }
});

test("a file that can't be edited is refused with the reason, and only its bad meshes are left out", () => {
  const glb: Glb = readGLB(bytesOf("crate"));
  glb.json.meshes![0].primitives[0].extensions = { KHR_draco_mesh_compression: {} };
  const model = loadModel(writeGLB(glb));
  assert.equal(model.parts.length, 1);
  assert.match(model.skipped[0], /Draco/);
  assert.throws(() => loadModel(new Uint8Array(40)), /not a GLB/);
  assert.throws(() => loadModel(bytesOf("crate").subarray(0, 2000)), /cut short/);
});

test("copies that stand differently get the same step on their own top", () => {
  const model = loadModel(bytesOf("rock")), steps: Step[] = applyPlan([], { add: [{ op: "flatten", amount: 1 }] }, ["Rock"], { up: [0, 1, 0], ups: { "rock#2": [1, 0, 0] } });
  const high = (m: Model, k: number) => { const p = m.parts[0].position; let v = -Infinity; for (let i = k; i < p.length; i += 3) v = Math.max(v, p[i]); return v; };
  const [one, two] = ["rock#1", "rock#2"].map(c => evaluate(model, steps, c).model);
  assert.ok(high(one, 1) < high(model, 1) * 0.8 && Math.abs(high(one, 0) - high(model, 0)) < 0.05);
  assert.ok(high(two, 0) < high(model, 0) * 0.8 && Math.abs(high(two, 1) - high(model, 1)) < 0.05);
});
