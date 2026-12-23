// The edit engine on the sample game's files: what an edit may change in a GLB, and what a plan may ask for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readGLB, writeGLB, type Glb } from "../src/edit-glb.ts";
import { Body, loadModel, saveModel, type Model } from "../src/edit-model.ts";
import { OPERATIONS } from "../src/edit-ops.ts";
import { applyPlan, evaluate, PlanError, slidersFor, type Plan, type Step } from "../src/edit-plan.ts";
import { bytesOf, click, NAMES, partsOf, raw, run } from "./edit-samples.ts";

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

/** The size of the slice of an object between two heights (0 to 1 of the height it has now): [x, y, z, middle x]. */
function slice(m: Model, from: number, to: number) {
  const body = new Body(m), { min, max } = body.bounds(), h = max[1] - min[1];
  const mask = Float64Array.from({ length: body.count }, (_, i) => { const y = (body.p[i * 3 + 1] - min[1]) / h; return y >= from && y <= to ? 1 : 0; }), b = body.bounds(mask);
  return { width: b.max[0] - b.min[0], deep: b.max[2] - b.min[2], height: h, middle: (b.max[0] + b.min[0]) / 2 };
}
const near = (a: number, b: number, by: number, what: string) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b}`);

test("above and below limit every operation that takes them to a band", () => {
  const at = (plan: Plan, name = "sprout") => { const r = run(name, plan); return [r.before, r.after] as const; };
  let [a, b] = at({ add: [{ op: "scale", width: 2, above: 0.75 }] });
  near(slice(b, 0, 0.6).width, slice(a, 0, 0.6).width, 0.02, "the stalk's width");
  near(slice(b, 0.85, 1).width, slice(a, 0.85, 1).width * 2, 0.06, "the bud's width");
  near(slice(b, 0, 1).height, slice(a, 0, 1).height, 1e-6, "the height");
  [a, b] = at({ add: [{ op: "scale", height: 2, below: 0.5 }] });
  near(slice(b, 0, 1).height, slice(a, 0, 1).height * 1.5, 0.02, "twice the lower half");
  near(slice(b, 0.8, 1).width, slice(a, 0.7, 1).width, 0.02, "the bud only moves up");
  [a, b] = at({ add: [{ op: "taper", top: 0.3, above: 0.5 }] }, "crate");
  near(slice(b, 0, 0.4).width, slice(a, 0, 0.4).width, 1e-6, "below the taper");
  assert.ok(slice(b, 0.98, 1).width < slice(a, 0.98, 1).width * 0.45);
  [a, b] = at({ add: [{ op: "lean", angle: 30, above: 0.2, below: 0.6 }] }, "lantern");
  near(slice(b, 0, 0.15).middle, slice(a, 0, 0.15).middle, 1e-6, "below the lean");
  near(slice(b, 0.95, 1).middle - slice(b, 0.62, 0.68).middle, slice(a, 0.95, 1).middle - slice(a, 0.62, 0.68).middle, 1e-3, "above the lean everything keeps its place to one another");
  [a, b] = at({ add: [{ op: "twist", angle: 90, above: 0.5 }] }, "crate");
  near(slice(b, 0, 0.45).deep, slice(a, 0, 0.45).deep, 1e-6, "below the twist");
  for (const op of ["finish", "glow"]) assert.throws(() => applyPlan([], { add: [{ op, below: 0.5 }] }, ["Box"]), /works on whole parts/);
  assert.doesNotThrow(() => applyPlan([], { add: [{ op: "finish", above: 0, below: 1 }] }, ["Box"]));
});

test("a colour up to height 1 covers the very top", () => {
  const { after } = run("crate", { add: [{ op: "recolor", color: "#0000ff", above: 0.5, below: 1 }] }), lid = after.parts.find(p => p.name === "Lid")!;
  let top = -Infinity;
  for (let i = 1; i < lid.position.length; i += 3) top = Math.max(top, lid.position[i]);
  for (let v = 0; v < lid.position.length / 3; v++) if (lid.position[v * 3 + 1] === top) assert.ok(lid.look.color[2] * (lid.color?.[v * 4 + 2] ?? 1) > 0.99 && lid.look.color[0] * (lid.color?.[v * 4] ?? 1) < 0.01);
});

test("a cover changes the finish of the parts it lies on, and of no other", () => {
  const { before, after } = run("lantern", { add: [{ op: "cover", with: "rust", where: "all", below: 0.5 }] }), look = (m: Model, name: string) => m.parts.find(p => p.name === name)!.look;
  for (const name of ["Lamp", "Cap"]) assert.deepEqual(look(after, name), look(before, name));
  assert.ok(look(after, "Base").roughness > look(before, "Base").roughness);
});

test("lighter and darker by the same amount look like the same step, for light and dark colours", () => {
  for (const name of ["rock", "lantern"]) for (const l of [0.1, 0.3]) {
    const mean = (lightness: number) => { const { after } = run(name, { add: [{ op: "shade", lightness }] }), c = after.parts[0].look.color; return Math.sqrt(0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]); };
    assert.ok(mean(l) - mean(0) > l * 0.3, `${name} +${l}`);
    assert.ok(mean(-l) < mean(0) * (1 - l * 0.9), `${name} -${l}`);
  }
});

test("a dent on a flat top goes in the middle", () => {
  const { before, after } = run("crate", { add: [{ op: "push", where: "top", distance: -0.2, radius: 0.4 }] }), body = new Body(after), top = new Body(before).bounds().max[1];
  let low = Infinity, at = [0, 0];
  for (const l of body.limbsOf("Lid")) for (const i of l.point) if (Math.hypot(body.p[i * 3], body.p[i * 3 + 2]) < 0.3 && body.p[i * 3 + 1] < low) { low = body.p[i * 3 + 1]; at = [body.p[i * 3], body.p[i * 3 + 2]]; }
  assert.ok(low < top - 0.12, `the middle went down to ${low}`);
  near(Math.hypot(...at), 0, 0.12, "the deepest point");
});
