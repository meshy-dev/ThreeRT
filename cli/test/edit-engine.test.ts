// The edit engine on the sample game's files: what an edit may change in a GLB, and what a plan may ask for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GlbWriter, readGLB, writeGLB, type Glb } from "../src/edit-glb.ts";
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
    // A scaled skeleton gets one more node above it.
    const skip = new Set(["accessors", "bufferViews", "buffers", "meshes", "materials", "asset", "extensionsUsed", ...(name === "sprout" ? ["nodes", "scenes"] : [])]);
    for (const [i, { children, ...node }] of a.json.nodes!.entries()) { const { children: now, ...rest } = b.json.nodes![i]; assert.deepEqual(rest, node); assert.equal(now?.length, children?.length); }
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
    [{ op: "smooth", strength: 1 }, "strength", /amount/], [{ op: "shade", lightness: "dark" }, "lightness", /-1 to 1/], [{ op: "scale", above: 0.7, below: 0.2 }, "above", /less than below/],
    [{ op: "taper", above: 1 }, "above", /less than below/], [{ op: "twist", below: 0 }, "below", /less than below/],
  ];
  for (const [written, field, allowed] of bad) {
    try { applyPlan([], { add: [{ op: "finish" }, written as { op: string }] }, parts, place); assert.fail("accepted " + JSON.stringify(written)); } catch (e) {
      assert.ok(e instanceof PlanError, String(e));
      const [p] = e.problems;
      assert.equal(p.field, field); assert.match(p.step, /^step 2/); assert.match(p.allowed!, allowed);
      assert.ok(p.message.includes(field) || p.message.includes(String(written[field])), p.message);
      assert.doesNotThrow(() => applyPlan([], { add: [p.example as { op: string }] }, parts, place), JSON.stringify(p.example));
    }
  }
  const steps = applyPlan([], { add: [{ op: "flatten" }] }, parts);
  // A change, a removal and a field that is no list: on an object with steps, on one without, and on one whose steps are for another copy.
  const wrong: [object, string, RegExp][] = [
    [{ change: [{ step: "flatten9", amount: 1 }] }, "step", /flatten9/], [{ change: [{ step: "flatten1", amount: 4 }] }, "amount", /amount is 4.*0 to 1.*"amount":1/s],
    [{ change: [{ step: "flatten1", height: 0.5 }] }, "height", /no value called "height"/], [{ change: [{ step: "flatten1", above: 0.9, below: 0.1 }] }, "above", /less than below/],
    [{ change: ["flatten1"] }, "change", /object/], [{ remove: ["moss1"] }, "remove", /no step "moss1"/], [{ add: [null] }, "", /object/],
    [{ add: { op: "flatten" } }, "add", /list/], [{ change: { step: "flatten1" } }, "change", /list/], [{ remove: "flatten1" }, "remove", /list/], [{ sliders: "amount" }, "sliders", /list/],
  ];
  for (const list of [steps, [], steps.map(s => ({ ...s, on: ["other"] }))]) for (const [plan, field, says] of wrong) {
    try { applyPlan(list, plan, parts, { on: ["mine"] }); assert.fail("accepted " + JSON.stringify(plan)); } catch (e) {
      assert.ok(e instanceof PlanError, String(e));
      const [p] = e.problems, x = p.example as Record<string, unknown>;
      if (list === steps) { assert.equal(p.field ?? "", field); assert.match(e.message, says); }
      assert.doesNotThrow(() => applyPlan(list, x.op ? { add: [x as { op: string }] } : x.step ? { change: [x as { step: string }] } : x, parts, { on: ["mine"] }), `${JSON.stringify(plan)}: ${JSON.stringify(x)}`);
    }
  }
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

test("smoothing a band leaves the rest alone, and the parts joined", () => {
  for (const name of ["lantern", "rock", "crate", "mushroom"]) {
    const { before, after } = run(name, { add: [{ op: "smooth", amount: 1, above: 0.7 }] }), { min, max } = new Body(before).bounds(), limit = min[1] + (max[1] - min[1]) * 0.6;
    // The points two parts share are still shared.
    const joined = (m: Model) => { const b = new Body(m), owners = new Map<number, Set<string>>(); for (const l of b.limbs) for (const i of l.point) (owners.get(i) ?? owners.set(i, new Set()).get(i)!).add(l.part.name); return [...owners.values()].filter(o => o.size > 1).length; };
    assert.ok(joined(after) >= joined(before), `${name}: a gap opened`);
    for (const [i, p] of before.parts.entries()) for (let v = 0; v < p.position.length; v += 3) {
      if (p.position[v + 1] + p.toAsset[13] < limit) for (let k = 0; k < 3; k++) near(after.parts[i].position[v + k], p.position[v + k], 1e-4, `${name}: a point below the band`);
    }
  }
});

test("a cover grows with its amount, up to the whole object, patchy or not", () => {
  for (const name of ["rock", "crate"]) for (const patchy of [0, 0.5, 1]) {
    let last = -1;
    for (const amount of [0.1, 0.4, 0.7, 1]) {
      const { after } = run(name, { add: [{ op: "cover", with: "snow", where: "all", amount, patchy }] });
      let white = 0, all = 0;
      for (const p of after.parts) for (let v = 0; v < p.position.length / 3; v++) { all++; if (Math.min(...[0, 1, 2].map(k => p.look.color[k] * (p.color?.[v * 4 + k] ?? 1))) > 0.6) white++; }
      assert.ok(white / all > last + 0.02 || white === all, `${name}, patchy ${patchy}, amount ${amount}: ${white / all} after ${last}`);
      last = white / all;
    }
    assert.ok(last > 0.97, `${name} at the full amount: ${last}`);
  }
});

/** A file made of simple meshes, for what the samples don't have. */
function file(parts: { name: string; position: number[]; index?: number[]; node?: object; targets?: object[] }[], more: (w: GlbWriter) => void = () => {}) {
  const w = new GlbWriter({ json: { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: parts.map((_, i) => i) }], nodes: parts.map((p, i) => ({ name: p.name, mesh: i, ...p.node })), meshes: [], materials: [] } as unknown as Glb["json"], bin: new Uint8Array(0), extra: [] });
  for (const p of parts) w.json.meshes!.push({ name: p.name, primitives: [{ attributes: { POSITION: w.add(Float32Array.from(p.position), "VEC3", { target: 34962, bounds: true }) }, ...(p.index ? { indices: w.add(Uint32Array.from(p.index), "SCALAR", { target: 34963 }) } : {}), ...(p.targets ? { targets: p.targets } : {}) }] } as never);
  more(w);
  return w.finish();
}
/** A box, cut into n x n squares on each side. */
function box(n = 1, size = 1, at = [0, 0, 0]) {
  const position: number[] = [], index: number[] = [];
  for (const [u, v, w, s] of [[0, 1, 2, 1], [1, 2, 0, 1], [2, 0, 1, 1], [1, 0, 2, -1], [2, 1, 0, -1], [0, 2, 1, -1]]) {
    const base = position.length / 3;
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) { const p = [0, 0, 0]; p[u] = i / n - 0.5; p[v] = j / n - 0.5; p[w] = s / 2; position.push(...p.map((x, k) => x * size + at[k])); }
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const a = base + i * (n + 1) + j, b = a + n + 1; index.push(a, b, b + 1, a, b + 1, a + 1); }
  }
  return { position, index };
}
const edit = (bytes: Uint8Array, plan: Plan) => { const before = loadModel(bytes), r = evaluate(before, applyPlan([], plan, partsOf(before), { up: [0, 1, 0] })); return { before, after: r.model, warnings: r.warnings.map(w => w.message).join() }; };
const highest = (m: Model, part: string) => { const b = new Body(m); return b.bounds(b.mask(part)); };

test("a mirrored part has its top at the top", () => {
  const { after } = edit(file([{ name: "Left", ...box(6) }, { name: "Right", ...box(6), node: { scale: [-1, 1, 1], translation: [3, 0, 0] } }]), { add: [{ op: "cover", with: "snow", where: "top", amount: 1, thickness: 0.05 }] });
  for (const name of ["Left", "Right"]) assert.ok(highest(after, name).max[1] > 0.52, `${name} grew upwards`);
  for (const p of after.parts) for (let v = 0; v < p.position.length / 3; v++) if (p.position[v * 3 + 1] < 0) assert.ok(!p.color || p.color[v * 4] < 1.001 && Math.abs(p.position[v * 3 + 1]) <= 0.5 + 1e-6, "nothing below");
});

test("a coarse part next to a very detailed one can still be edited", () => {
  const bytes = file([{ name: "Statue", ...box(75, 1, [0, 2, 0]) }, { name: "Pedestal", ...box(1) }]);
  for (const step of [{ op: "twist", angle: 90 }, { op: "recolor", color: "#ff0000", above: 0.1, below: 0.2 }]) {
    const { before, after } = edit(bytes, { add: [step] });
    assert.ok(before.parts[0].index.length / 3 > 60000);
    assert.ok(after.parts[1].index.length > 3000, `${step.op}: ${after.parts[1].index.length / 3} triangles`);
  }
});

test("a floor is its own top, hills and all", () => {
  for (const hills of [0, 0.04, 0.09]) {
    const { position, index } = box(12, 10), flat = position.map((v, i) => i % 3 === 1 ? Math.sin(position[i - 1]) * hills * 5 : v), square = index.slice(12 * 12 * 12, 12 * 12 * 18);
    const { after } = edit(file([{ name: "Floor", position: flat.slice(169 * 6, 169 * 9), index: square.map(i => i - 338) }]), { add: [{ op: "cover", with: "snow", amount: 1 }] });
    const c = after.parts[0].color!, light = Array.from({ length: c.length / 4 }, (_, v) => after.parts[0].look.color[0] * c[v * 4]).filter(v => v > 0.6).length / (c.length / 4);
    assert.ok(light > 0.9, `hills of ${hills}: ${light}`);
  }
});

test("textures that hide a change are named", () => {
  const glb = readGLB(bytesOf("crate"));
  for (const m of glb.json.materials!) Object.assign(m.pbrMetallicRoughness ??= {}, { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 0 } });
  const bytes = writeGLB(glb);
  assert.match(edit(bytes, { add: [{ op: "finish", shine: 0 }] }).warnings, /texture for shine/);
  assert.match(edit(bytes, { add: [{ op: "shade", lightness: 0.5 }] }).warnings, /can't get lighter/);
});

test("a flattened top keeps the parts below its lid apart", () => {
  const { after } = run("crate", { add: [{ op: "flatten", where: "top", amount: 1, depth: 0.4 }] });
  assert.ok(highest(after, "Lid").max[1] - highest(after, "Box").max[1] > 1e-3);
});

test("sparse data is read, and a part scaled to nothing keeps nobody else from changing", () => {
  const bytes = file([{ name: "Box", ...box(1) }, { name: "Helper", ...box(1), node: { scale: [0, 0, 0] } }], w => {
    const view = (data: Uint8Array) => { w.add(new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4), "SCALAR"); return w.json.accessors!.pop()!.bufferView!; };
    const indices = view(new Uint8Array(Uint32Array.from([2]).buffer)), values = view(new Uint8Array(Float32Array.from([0, 0.5, 0]).buffer));
    w.json.meshes![0].primitives[0].targets = [{ POSITION: w.json.accessors!.push({ componentType: 5126, count: 24, type: "VEC3", sparse: { count: 1, indices: { bufferView: indices, componentType: 5125 }, values: { bufferView: values } } }) - 1 }];
  });
  const { before, after } = edit(bytes, { add: [{ op: "scale", height: 2 }] });
  assert.deepEqual([...before.parts[0].targets[0].POSITION.subarray(3, 9)], [0, 0, 0, 0, 0.5, 0]);
  near(after.parts[0].targets[0].POSITION[7], 1, 1e-6, "what a moving face moves by grows with it");
  assert.match(before.skipped.join(), /Helper is scaled to nothing/);
});

test("joints and hinges that stay behind are named", () => {
  assert.match(run("sprout", { add: [{ op: "taper" }] }).warnings.map(w => w.message).join(), /bones move Sprout/);
  assert.equal(run("sprout", { add: [{ op: "scale", size: 2 }] }).warnings.length, 0);
  const glb = readGLB(bytesOf("crate"));
  glb.json.animations = [{ channels: [{ sampler: 0, target: { node: glb.json.nodes!.findIndex(n => n.name === "Lid"), path: "rotation" } }], samplers: [] }] as never;
  assert.match(edit(writeGLB(glb), { add: [{ op: "scale", size: 2 }] }).warnings, /moves Lid around a point/);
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
