// The edit engine on the sample game's files: what an edit may change in a GLB, and what a plan may ask for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { partFacts } from "../asset/describe.ts";
import { GlbWriter, readGLB, writeGLB, type Glb } from "../asset/glb.ts";
import { Body, covering, loadModel, normalize, saveModel, turn, type Model, type Vec3 } from "../asset/model.ts";
import { applyPlan, evaluate, PlanError, type Place, type Plan } from "../asset/plan.ts";
import { bytesOf, click, NAMES, partsOf, raw, run } from "./samples.ts";

test("an edit turns a file's own shading with the surface and doesn't make it anew", () => {
  // The normals of the lantern are up to 36 degrees from the plain ones of its faces.
  const before = loadModel(bytesOf("lantern"));
  for (const p of before.parts) p.tangent = Float32Array.from({ length: p.normal.length / 3 * 4 }, (_, i) => i % 4 === 3 ? -1 : normalize([p.normal[(i >> 2) * 3 + 1], -p.normal[(i >> 2) * 3], 1e-3])[i % 4]);
  const grown = (step: Record<string, number>) => evaluate(before, applyPlan([], { add: [{ op: "scale", ...step }] }, partsOf(before), {})).model.parts;
  for (const [i, p] of grown({ size: 2 }).entries()) {
    assert.deepEqual(p.normal, before.parts[i].normal);
    assert.deepEqual(p.tangent, before.parts[i].tangent);
  }
  // A stretch has one right answer, also for a part whose node mirrors it and sets its x axis upright.
  before.parts[1].toAsset = [0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1];
  for (const [i, p] of grown({ height: 1.5 }).entries()) for (let v = 0; v < p.normal.length / 3; v++) {
    const was = before.parts[i], up = i === 1 ? 0 : 1;
    for (const [now, old, size, by] of [[p.normal, was.normal, 3, 1 / 1.5], [p.tangent!, was.tangent!, 4, 1.5]] as const)
      normalize([0, 1, 2].map(k => old[v * size + k] * (k === up ? by : 1))).forEach((x, k) => near(now[v * size + k], x, 1e-5, `${p.name} ${size}`));
  }
});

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
    const a = readGLB(source), b = readGLB(saveModel(source, before, after));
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
    [{ op: "flatten", below: 0, above: 0.9 }, "above", /less than below/], [{ op: "scale", above: 0.5, below: 0.5, height: 2 }, "above", /less than below/],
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
  // A change, a removal and a field that is no list, on an object with steps and on one without.
  const wrong: [object, string, RegExp][] = [
    [{ change: [{ step: "flatten9", amount: 1 }] }, "step", /flatten9/], [{ change: [{ step: "flatten1", amount: 4 }] }, "amount", /amount is 4.*0 to 1.*"amount":1/s],
    [{ change: [{ step: "flatten1", op: "round" }] }, "op", /flatten1 is a flatten.*Remove it/], [{ change: [{ step: "flatten1", op: "push", amount: 0.3 }] }, "op", /"op":"push"/], [{ change: [{ step: "flatten1", op: "melt" }] }, "op", /is a flatten/],
    [{ change: [{ step: "flatten1", height: 0.5 }] }, "height", /no value called "height"/], [{ change: [{ step: "flatten1", above: 0.9, below: 0.1 }] }, "above", /less than below/], [{ change: [{ step: "flatten1", above: 0.9, below: 0 }] }, "above", /less than below/],
    [{ change: ["flatten1"] }, "change", /object/], [{ remove: ["moss1"] }, "remove", /no step "moss1"/], [{ add: [null] }, "", /object/],
    [{ add: { op: "flatten" } }, "add", /list/], [{ change: { step: "flatten1" } }, "change", /list/], [{ remove: "flatten1" }, "remove", /list/],
  ];
  for (const list of [steps, []]) for (const [plan, field, says] of wrong) {
    try { applyPlan(list, plan, parts); assert.fail("accepted " + JSON.stringify(plan)); } catch (e) {
      assert.ok(e instanceof PlanError, String(e));
      const [p] = e.problems, x = p.example as Record<string, unknown>;
      if (list === steps) { assert.equal(p.field ?? "", field); assert.match(e.message, says); }
      assert.doesNotThrow(() => applyPlan(list, x.op ? { add: [x as { op: string }] } : x.step ? { change: [x as { step: string }] } : x, parts), `${JSON.stringify(plan)}: ${JSON.stringify(x)}`);
    }
  }
  assert.throws(() => applyPlan([], { add: [{ op: "push" }] }, parts, {}), /push/);
  assert.equal(applyPlan(steps, { change: [{ step: "flatten1", op: "flatten", amount: 0.3 }] }, parts)[0].values.amount, 0.3);
  assert.equal(steps.length, 1);
});

test("one bad step means no step at all", () => {
  const model = loadModel(bytesOf("rock")), steps = applyPlan([], { add: [{ op: "flatten" }] }, partsOf(model)), copy = structuredClone(steps);
  assert.throws(() => applyPlan(steps, { remove: ["flatten1"], add: [{ op: "smooth" }, { op: "smooth", amount: 7 }] }, partsOf(model)), PlanError);
  assert.deepEqual(steps, copy);
});

test("a file that can't be edited is refused with the reason, and only its bad meshes are left out", () => {
  const glb: Glb = readGLB(bytesOf("crate"));
  glb.json.meshes![0].primitives[0].extensions = { KHR_draco_mesh_compression: {} };
  const model = loadModel(writeGLB(glb));
  assert.equal(model.parts.length, 1);
  assert.match(model.skipped[0], /Draco/);
  const empty = readGLB(bytesOf("crate")), { accessors, meshes } = empty.json, [p] = meshes![0].primitives;
  meshes![0].primitives.push({ ...p, indices: accessors!.push({ ...accessors![p.indices!], count: 0 }) - 1 });
  assert.deepEqual(loadModel(writeGLB(empty)).skipped, ["Box has no triangles"], "an operation would never end");
  // meshopt: every view is of a second buffer that is not in the file, also that of a skeleton.
  for (const name of ["sprout", "lantern"]) {
    const { json, bin } = readGLB(bytesOf(name)), parts = partsOf(loadModel(bytesOf(name)));
    for (const v of json.bufferViews!) v.buffer = 1;
    json.extensionsUsed = ["EXT_meshopt_compression"];
    json.buffers!.push({ ...json.buffers![0] });
    assert.deepEqual(loadModel(writeGLB({ json, bin: bin.subarray(0, bin.length >> 1), extra: [] })).skipped, parts.map(p => p + " is meshopt-compressed"));
  }
  assert.throws(() => loadModel(new Uint8Array(40)), /not a GLB/);
  assert.throws(() => loadModel(bytesOf("crate").subarray(0, 2000)), /cut short/);
});

test("a file with a compressed copy of its data beside the plain one can be edited, and no loader prefers the old copy", () => {
  const glb = readGLB(bytesOf("crate")), packed = { EXT_meshopt_compression: { buffer: 0 } };
  glb.json.extensionsUsed = Object.keys(packed);
  for (const v of glb.json.bufferViews!) Object.assign(v, { extensions: packed });
  const source = writeGLB(glb), before = loadModel(source), after = evaluate(before, applyPlan([], { add: [{ op: "scale", part: "Lid", height: 2 }] }, ["Box", "Lid"])).model;
  const { meshes, accessors, bufferViews } = readGLB(saveModel(source, before, after)).json;
  assert.deepEqual(meshes!.map(({ primitives: [p] }) => "extensions" in bufferViews![accessors![p.attributes.POSITION].bufferView!]), [true, false], "Box, Lid");
});

test("a step works on what is the top for its own way up", () => {
  const model = loadModel(bytesOf("rock")), flat = (up: Vec3) => evaluate(model, applyPlan([], { add: [{ op: "flatten", amount: 1 }] }, ["Rock"], { up })).model;
  const high = (m: Model, k: number) => { const p = m.parts[0].position; let v = -Infinity; for (let i = k; i < p.length; i += 3) v = Math.max(v, p[i]); return v; };
  const [one, two] = [flat([0, 1, 0]), flat([1, 0, 0])];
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

/** How many points belong to more than one part. */
const joined = (m: Model) => { const b = new Body(m), owners = new Map<number, Set<string>>(); for (const l of b.limbs) for (const i of l.point) (owners.get(i) ?? owners.set(i, new Set()).get(i)!).add(l.part.name); return [...owners.values()].filter(o => o.size > 1).length; };

test("smoothing a band leaves the rest alone, and the parts joined", () => {
  for (const name of ["lantern", "rock", "crate", "mushroom"]) {
    const { before, after } = run(name, { add: [{ op: "smooth", amount: 1, above: 0.7 }] }), { min, max } = new Body(before).bounds(), limit = min[1] + (max[1] - min[1]) * 0.6;
    // The points two parts share are still shared.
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
const edit = (bytes: Uint8Array, plan: Plan, place: Place = {}) => { const before = loadModel(bytes), r = evaluate(before, applyPlan([], plan, partsOf(before), { up: [0, 1, 0], ...place })); return { before, after: r.model, warnings: r.warnings.map(w => w.message).join() }; };
const highest = (m: Model, part: string) => { const b = new Body(m); return b.bounds(b.mask(part)); };

test("painting a part leaves those beside it alone, but for the corners along an edge that they share", () => {
  const { before, after } = run("lantern", { add: [{ op: "recolor", part: "Post", where: "top", color: "#ff0000" }] });
  assert.deepEqual(after.parts.filter((p, i) => p !== before.parts[i]).map(p => p.name), ["Post"]);
  const square = (x: number) => ({ position: [x, 0, 0, x + 1, 0, 0, x + 1, 1, 0, x, 1, 0], index: [0, 1, 2, 0, 2, 3] });
  const r = edit(file([{ name: "Left", ...square(0) }, { name: "Right", ...square(1) }]), { add: [{ op: "recolor", part: "Left", above: 0.5 }] });
  assert.ok(joined(r.after) > 30, "a crack opens there when bones bend it");
  assert.ok(r.after.parts[1].index.length < r.after.parts[0].index.length / 20);
});

test("faces of a file without normals stay flat when it is scaled or painted", () => {
  const bytes = file([{ name: "Fold", position: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], index: [0, 1, 2, 0, 3, 1] }]);
  for (const step of [{ op: "scale", size: 2 }, { op: "recolor", above: 0.5 }]) {
    const { before, after } = edit(bytes, { add: [step] }), saved = saveModel(bytes, before, after);
    assert.ok(saved !== bytes && !("NORMAL" in readGLB(saved).json.meshes![0].primitives[0].attributes), step.op);
  }
});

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
  for (const m of glb.json.materials!) { Object.assign(m.pbrMetallicRoughness ??= {}, { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 0 } }); m.emissiveTexture = { index: 0 }; }
  const bytes = writeGLB(glb);
  assert.match(edit(bytes, { add: [{ op: "finish", shine: 0 }] }).warnings, /texture for shine/);
  assert.match(edit(bytes, { add: [{ op: "glow", strength: 5 }] }).warnings, /have a picture for the glow, and what is black in it stays dark/);
  assert.equal(edit(bytes, { add: [{ op: "glow", strength: 0 }] }).warnings, "");
  for (const more of [{ lightness: 0.5 }, { colorfulness: -1 }, { lightness: -0.2, colorfulness: -0.5 }]) assert.match(edit(bytes, { add: [{ op: "shade", ...more }] }).warnings, /can't get lighter, paler/);
  assert.equal(edit(bytes, { add: [{ op: "shade", lightness: -0.5 }] }).warnings, "");
});

test("a part with an unlit material is named and left alone where only light would show the change", () => {
  const glb = readGLB(bytesOf("crate"));
  glb.json.materials![1].extensions = { KHR_materials_unlit: {} };
  for (const step of [{ op: "finish", shine: 0.9 }, { op: "glow" }]) {
    const { before, after, warnings } = edit(writeGLB(glb), { add: [step] });
    assert.deepEqual([warnings, after.parts[1] === before.parts[1], after.parts[0] === before.parts[0]], ["Lid has an unlit material, which shows neither shine nor glow, and stays as it is", true, false]);
  }
  assert.equal(edit(writeGLB(glb), { add: [{ op: "recolor", color: "#d02020" }] }).warnings, "");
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

test("a part gets a new form without bending what only touches it", () => {
  const chest = file([{ name: "Box", ...box(4, 1, [0, 0.5, 0]) }, { name: "Lid", ...box(4), node: { scale: [1, 0.2, 1], translation: [0, 1.1, 0] } }]);
  assert.equal(joined(loadModel(chest)), 25);
  for (const step of [{ op: "scale", width: 1.4 }, { op: "scale", size: 0.6 }, { op: "taper", top: 0.4 }, { op: "lean", angle: 20 }, { op: "twist", angle: 45 }, { op: "round", amount: 1 }]) {
    const { before, after } = edit(chest, { add: [{ ...step, part: "Lid" }] });
    assert.equal(after.parts[0], before.parts[0], `${step.op}: the box`);
    assert.notEqual(after.parts[1], before.parts[1], `${step.op}: the lid`);
  }
  const wide = edit(chest, { add: [{ op: "scale", part: "Box", width: 1.4 }] });
  assert.equal(wide.after.parts[1], wide.before.parts[1], "the lid on a box that only gets wider");
  // Where the two still touch, later bumps open no gap.
  const { after } = edit(chest, { add: [{ op: "scale", part: "Lid", height: 2 }, { op: "roughen", amount: 0.05 }] });
  assert.ok(joined(after) >= 25, `${joined(after)} points are still shared`);
});

/** Two boxes on two bones, which stand in the scene or in nodes of their own. `skins`: 2 when the first has only one of them. */
const animated = (nodes: number, skins = 1) => file([{ name: "Body", ...box(2, 1, [0, 0.5, 0]), node: { skin: 0 } }, { name: "Head", ...box(2, 1, [0, 1.5, 0]), node: { skin: skins - 1 } }], w => {
  const list = w.json.nodes!, bones = [0, 1].map(i => list.push({ name: "bone" + i }) - 1), roots = Array.from({ length: nodes }, (_, i) => list.push({ name: "rig" + i, children: nodes === 1 ? bones : [bones[i]] }) - 1);
  w.json.skins = skins === 1 ? [{ joints: bones }] : [{ joints: [bones[0]] }, { joints: [bones[1], bones[0]] }];
  w.json.scenes![0].nodes!.push(...roots.length ? roots : bones);
});

test("the pieces of an animated body stay sewn together", () => {
  const { before, after } = edit(animated(1), { add: [{ op: "scale", part: "Head", width: 1.5 }] });
  assert.equal(joined(after), joined(before));
});

test("a skeleton grows along once, wherever its top bones stand and however many skins share them", () => {
  for (const nodes of [0, 1, 2]) for (const skins of [1, 2]) {
    let bytes = animated(nodes, skins);
    // The second edit is one of the first one's export.
    for (const more of [{ height: 2 }, { width: 1.5 }]) {
      const { before, after, warnings } = edit(bytes, { add: [{ op: "scale", ...more }] }), saved = loadModel(bytes = saveModel(bytes, before, after));
      assert.equal(warnings, "");
      for (const part of ["Body", "Head"]) assert.deepEqual(highest(saved, part), highest(after, part), `${part}, ${nodes} nodes, ${skins} skins`);
    }
  }
});

test("scaling a skeleton shared by two scenes keeps each scene's own costume", () => {
  const g = readGLB(bytesOf("sprout")), j = g.json;
  j.nodes!.push({ ...j.nodes![0], name: "Other", mesh: 1 });
  j.meshes!.push(structuredClone(j.meshes![0]));
  j.meshes![1].primitives[0].material = j.materials!.push({ pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }) - 1;
  j.scenes = [{ nodes: [1, 0] }, { nodes: [1, 5] }];
  j.scene = 1;
  let bytes = writeGLB(g);
  for (const height of [2, 0.7]) {
    const { before, after } = edit(bytes, { add: [{ op: "scale", height }] });
    const { nodes, scenes } = readGLB(bytes = saveModel(bytes, before, after)).json;
    const meshes = (i: number): number[] => nodes![i].mesh === undefined ? (nodes![i].children ?? []).flatMap(meshes) : [i];
    assert.deepEqual(scenes!.map(s => s.nodes!.flatMap(meshes)), [[0], [5]]);
  }
});

test("what stands on a leaning part goes along, upright", () => {
  // The mushroom's cap reaches down over the top of its stem.
  for (const [asset, part, above] of [["lantern", "Post", ["Lamp", "Cap"]], ["mushroom", "Stem", ["Cap"]]] as const) {
    const { before, after } = run(asset, { add: [{ op: "lean", part, angle: 20 }] }), far = Math.tan(20 * Math.PI / 180) * (highest(before, part).max[1] - highest(before, part).min[1]);
    for (const name of above) {
      const [a, b] = [before, after].map(m => m.parts.find(p => p.name === name)!.position);
      for (let i = 0; i < a.length; i += 3) { near(b[i] - a[i], far, 1e-4, `${name} sideways`); near(b[i + 1], a[i + 1], 1e-6, `${name} up`); }
    }
    assert.equal(after.parts.find(p => p.name === "Base"), before.parts.find(p => p.name === "Base"));
  }
  // What hangs keeps its upper end where it hangs.
  const slab = (name: string, x: number, y: number, w: number, h: number) => ({ name, ...box(2), node: { scale: [w, h, 0.2], translation: [x, y, 0] } });
  // What is at its side stays there.
  const arm = edit(file([slab("Pole", 0, 1.5, 0.2, 3), slab("Arm", 1, 2, 2, 0.2)]), { add: [{ op: "lean", part: "Pole", angle: 45 }] });
  near(highest(arm.after, "Arm").min[0], 1.9, 1e-4, "the arm on its pole");
  const lamp = edit(file([slab("Pole", 0, 1.5, 0.2, 3), slab("Arm", 1, 3.1, 2.2, 0.2), slab("Sign", 1.8, 2.6, 0.2, 0.8)]), { add: [{ op: "lean", part: "Sign", angle: 30 }] });
  const ends = (m: Model) => { const b = new Body(m), { max } = b.bounds(b.mask("Sign")); const at = (y: number) => b.bounds(b.mask("Sign").map((v, i) => v && Math.abs(b.p[i * 3 + 1] - y) < 1e-3 ? 1 : 0)).min[0]; return [at(max[1]), at(max[1] - 0.8)]; };
  near(ends(lamp.after)[0], ends(lamp.before)[0], 1e-5, "the upper end of the sign");
  assert.ok(ends(lamp.after)[1] < ends(lamp.before)[1] - 0.3, "the lower end swings");
});

test("parts pulled into a ball keep their order", () => {
  const { after } = run("crate", { add: [{ op: "round", amount: 1 }] });
  assert.ok(highest(after, "Lid").max[1] - highest(after, "Box").max[1] > 1e-3);
  assert.ok(run("rock", { add: [{ op: "round", amount: 1 }] }).after.parts[0].position.every(Number.isFinite));
});

/** A sheet with a front and a back in the same place. */
function leaf(bend: number, turned = false) {
  const n = 8, position: number[] = [], index: number[] = [];
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) { const x = i / n - 0.5, z = j / n - 0.5; position.push(x, bend * Math.sin(3 * x) * Math.cos(2 * z), z); }
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const a = i * (n + 1) + j, b = a + n + 1; index.push(a, a + 1, b + 1, a, b + 1, b); }
  const count = position.length / 3, back = index.map((_, i) => index[i - i % 3 + [0, 2, 1][i % 3]]), [first, second] = turned ? [back, index] : [index, back];
  return { bytes: file([{ name: "Leaf", position: [...position, ...position], index: [...first, ...second.map(v => v + count)] }]), faces: index.length };
}
test("a leaf with a front and a back in one place has snow on one side, and both sides move together", () => {
  for (const bend of [0, 0.15]) for (const turned of [false, true]) {
    const { bytes, faces } = leaf(bend, turned), what = `bend ${bend}, ${turned ? "back" : "front"} first`;
    /** Mean whiteness of the side that faces up or down. */
    const white = (m: Model, up: boolean) => {
      const p = m.parts[0], half = p.index.length / 2, list = p.index.subarray(up !== turned ? 0 : half, up !== turned ? half : p.index.length);
      return list.reduce((s, v) => s + p.look.color[2] * (p.color?.[v * 4 + 2] ?? 1), 0) / list.length;
    };
    const paint = (where: string) => edit(bytes, { add: [{ op: "shade", lightness: -1 }, { op: "cover", with: "snow", where, amount: 1, thickness: 0.05 }] });
    for (const up of [true, false]) {
      const { before, after } = paint(up ? "top" : "bottom"), lift = new Body(after).bounds(), was = new Body(before).bounds();
      assert.ok(white(after, up) > (bend ? 0.6 : 0.85) && white(after, !up) < 0.01, `${what}: ${white(after, up)} on the side with snow, ${white(after, !up)} on the other`);
      assert.ok(up ? lift.max[1] > was.max[1] + 0.02 : lift.min[1] < was.min[1] - 0.02, `${what}: snow rises from its side`);
    }
    if (!bend) assert.match(edit(bytes, { add: [{ op: "recolor", color: "#ff0000", where: "sides" }] }).warnings, /nothing lies/);
    for (const op of ["roughen", "push"]) {
      const { after } = edit(bytes, { add: [{ op, ...(op === "push" ? { where: "click", distance: -0.2 } : { amount: 0.1 }) }] }, { at: [0, 0, 0], facing: [0, turned ? -1 : 1, 0] }), body = new Body(after);
      assert.ok(after.parts[0].index.length >= faces * 2 && body.count * 2 === body.limbs[0].point.length, `${what}: ${op} keeps the sides together`);
      assert.ok(body.bounds().max[1] - body.bounds().min[1] > 0.05, `${what}: ${op} does something`);
    }
  }
});

test("a flattened spot leaves the far side of something thin alone", () => {
  /** How far a part reaches backwards at the clicked spot. */
  const behind = (m: Model, part: string, at: number[], axis: number, reach: number) => {
    const b = new Body(m), mask = b.mask(part), [u, v] = [0, 1, 2].filter(k => k !== axis);
    let low = Infinity;
    for (let i = 0; i < b.count; i++) if (mask[i] && Math.abs(b.p[i * 3 + u] - at[u]) < reach && Math.abs(b.p[i * 3 + v] - at[v]) < reach) low = Math.min(low, b.p[i * 3 + axis]);
    return low;
  };
  const top = file([{ name: "Top", ...box(10), node: { scale: [2, 0.05, 1] } }]), at = [0.2, 0.025, 0.1];
  const table = edit(top, { add: [{ op: "flatten", where: "click" }] }, { at: at as [number, number, number], facing: [0, 1, 0] });
  near(behind(table.after, "Top", at, 1, 0.12), -0.025, 1e-6, "the underside of the table");
  const spot = [0, 0.84, 0.0634], post = run("lantern", { add: [{ op: "flatten", where: "click", part: "Post" }] }, { at: spot as [number, number, number], facing: [0, 0, 1] });
  assert.ok(behind(post.after, "Post", spot, 2, 0.06) < -0.05, `the back of the post is at ${behind(post.after, "Post", spot, 2, 0.06)}`);
  assert.notDeepEqual(post.after.parts, post.before.parts);
});

test("only the vertices a part uses count", () => {
  const [left, right] = [box(2), box(2, 1, [5, 0, 0])], count = left.position.length / 3;
  const shared = file([{ name: "Left", position: [...left.position, ...right.position], index: left.index }, { name: "Right", ...right }], w => {
    const [a, b] = w.json.meshes!.map(m => m.primitives[0]);
    b.attributes = a.attributes;
    b.indices = w.add(Uint32Array.from(right.index.map(i => i + count)), "SCALAR", { target: 34963 });
  });
  const { before, after } = edit(shared, { add: [{ op: "scale", part: "Left", size: 2 }, { op: "recolor", part: "Left", color: "#ff0000", where: "top" }] }), b = highest(after, "Left");
  near(b.min[0], -1, 1e-6, "left"); near(b.max[0], 1, 1e-6, "right"); near(b.max[1], 1.5, 1e-6, "top");
  assert.equal(after.parts[1], before.parts[1]);
  assert.equal(edit(shared, { add: [{ op: "recolor", part: "Right", color: "#ff0000" }] }).after.parts[1].color, undefined, "one colour needs no list");
  const color = Float32Array.from({ length: count * 8 }, (_, i) => i < count * 4 ? 0 : 1);
  assert.equal(partFacts({ ...before, parts: [{ ...before.parts[1], color }] }).parts[0].color, "#ffffff", "white next to a black one");
  // Vertices that no face uses, a hundred metres away.
  const stray = edit(file([{ name: "Box", position: [...box(4).position, 0, 100, 0, 100, 100, 0], index: box(4).index }]), { add: [{ op: "cover", with: "snow", where: "top", amount: 1 }] });
  assert.equal(stray.warnings, "");
  assert.ok(new Body(stray.after).bounds().max[1] < 0.6);
  assert.equal(stray.after.parts[0].position[box(4).position.length + 1], 100, "they stay where they were");
});

test("what a file has for each vertex begins at a multiple of 4 bytes in an export", () => {
  const bytes = file([{ name: "Box", ...box(2) }], w => { w.json.meshes![0].primitives[0].attributes._ID = w.add(new Uint16Array(box(2).position.length / 3), "SCALAR", { target: 34962 }); });
  const { before, after } = edit(bytes, { add: [{ op: "flatten" }] }), { json } = readGLB(saveModel(bytes, before, after)), { bufferView, count } = json.accessors![json.meshes![0].primitives[0].attributes._ID];
  assert.equal(json.bufferViews![bufferView!].byteLength / count % 4, 0);
});

test("a door knob in a landscape keeps its detail", () => {
  const knob = box(12, 0.06);
  for (const width of [50, 4000]) {
    const { before, after } = edit(file([{ name: "Ground", ...box(1, width, [0, -width / 2, 0]) }, { name: "Knob", ...knob, node: { translation: [width * 0.4, 1, 0] } }, { name: "Plate", ...box(12, 0.06, [0.06, 0, 0]), node: { translation: [width * 0.4, 1, 0] } }]), { add: [{ op: "scale", part: "Knob", height: 1.5 }] });
    assert.equal(joined(before), 13 * 13, `${width} m: the knob is joined to its plate`);
    for (let i = 0; i < knob.position.length; i += 3) near(after.parts[1].position[i + 1], -0.03 + (knob.position[i + 1] + 0.03) * 1.5, 1e-6, `${width} m: a point of the knob`);
  }
});

test("every part has a name of its own, and the exact name wins", () => {
  const names = ["Wheel", "Wheel", "Wheel 2", "Cap", "cap", "Wheel"], bytes = file(names.map((name, i) => ({ name, ...box(1, 1, [i * 2, 0, 0]) })));
  assert.deepEqual(loadModel(bytes).parts.map(p => p.name), ["Wheel", "Wheel 3", "Wheel 2", "Cap", "cap", "Wheel 4"]);
  for (const [part, at] of [["Wheel 2", 2], ["cap", 4], ["Cap", 3], ["WHEEL", 0]] as const) {
    const { before, after } = edit(bytes, { add: [{ op: "recolor", part, color: "#ff0000" }] });
    assert.deepEqual(after.parts.flatMap((p, i) => p === before.parts[i] ? [] : [i]), [at], part);
  }
});

test("paint on a picture stays paint in later steps", () => {
  const glb = readGLB(bytesOf("crate"));
  for (const m of glb.json.materials!) { (m.pbrMetallicRoughness ??= {}).baseColorTexture = { index: 0 }; m.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1]; }
  const source = loadModel(writeGLB(glb)), list = (steps: Plan["add"], from = source) => evaluate(from, applyPlan([], { add: steps }, partsOf(from), {})).model.parts[0];
  /** The share of each channel at the first corner that is the picture's own hue, and the paint there. */
  const none = [0, 0, 0], left = ({ paint, color, look }: Model["parts"][number]) => [0, 1, 2].map(k => +(look.color[k] * ((color ? color[k] : 1) - paint![k])).toFixed(6)), over = ({ paint, look }: Model["parts"][number]) => [0, 1, 2].map(k => look.color[k] * paint![k]);
  for (const color of ["#ff0000", "#0000ff", "#000000"]) for (const change of [{ op: "shade", lightness: 0.5 }, { op: "shade", colorfulness: -1 }]) {
    const p = list([{ op: "recolor", color }, change]);
    assert.deepEqual(left(p), none, `${color}, ${JSON.stringify(change)}`);
    const bare = list([{ op: "recolor", color }, change], loadModel(bytesOf("crate")));
    over(p).forEach((v, k) => near(v, bare.look.color[k] * (bare.color?.[k] ?? 1), 1e-6, "as on an object without a picture"));
  }
  // A material that is lighter than white, as things that shine by themselves often are.
  const bright: Model = { ...source, parts: source.parts.map(p => ({ ...p, look: { ...p.look, color: [1.5, 1.5, 1.5] as [number, number, number] } })) };
  near(over(list([{ op: "recolor", color: "#ff0000", amount: 0.5 }], bright))[0], 0.5, 1e-6, "half of the paint is there");
});

test("a new colour says where a picture's own hue gives way to it", () => {
  const glb = readGLB(bytesOf("crate"));
  for (const m of glb.json.materials!) (m.pbrMetallicRoughness ??= {}).baseColorTexture = { index: 0 };
  const source = writeGLB(glb), edited = (add: Plan["add"]) => { const before = loadModel(source); return evaluate(before, applyPlan([], { add }, partsOf(before))).model; };
  const shares = (m: Model) => m.parts.map(p => { const all = p.paint && covering(p.paint, p.color); return all && [Math.min(...all), Math.max(...all)]; });
  assert.ok(shares(edited([{ op: "shade", lightness: -0.4 }])).every(f => !f), "a darker picture keeps its hue");
  // Half blue: half of the paint, and the other half of the colour goes on tinting the picture.
  for (const { paint, look } of edited([{ op: "recolor", color: "#0000ff", amount: 0.5 }]).parts) for (const [i, v] of paint!.entries()) near(v * look.color[i % 3], i % 3 === 2 ? 0.5 : 0, 1e-6, "half");
  // Also where snow makes new points, there is a value for each of them, and what lies clear of it keeps the picture.
  const after = edited([{ op: "cover", with: "snow", amount: 0.5 }, { op: "recolor", part: "Lid", color: "#0000ff" }]);
  assert.ok(after.parts.every(p => p.paint!.length === p.position.length));
  assert.deepEqual(shares(after)[after.parts.findIndex(p => p.name === "Lid")], [1, 1]);
  assert.ok(shares(after).some(f => f![0] === 0 && f![1] > 0.9));
});

test("a lean goes to four sides, whichever way is up", () => {
  const model = loadModel(bytesOf("lantern")), middle = (m: Model) => { const { min, max } = new Body(m).bounds(); return String(min.map((v, i) => Math.round((v + max[i]) * 50))); };
  for (const up of [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, 0, -1]] as Vec3[]) {
    const ends = ["left", "right", "me", "away"].map(towards => middle(evaluate(model, applyPlan([], { add: [{ op: "lean", towards }] }, partsOf(model), { up })).model));
    assert.equal(new Set([...ends, middle(model)]).size, 5, `${up}: ${ends.join(" | ")}`);
  }
});

test("a step for one part finds it by its name when the file has another order", () => {
  const glb = readGLB(bytesOf("crate")), w = new GlbWriter(glb), before = loadModel(glb), { json } = w, last = json.nodes!.length - 1;
  json.nodes!.reverse();
  for (const n of json.nodes!) if (n.children) n.children = n.children.map(c => last - c);
  for (const s of json.scenes!) s.nodes = s.nodes!.map(n => last - n);
  const turned = loadModel(w.finish()), steps = applyPlan([], { add: [{ op: "scale", part: "Lid", size: 1.5 }] }, partsOf(before));
  assert.notDeepEqual(turned.parts.map(p => [p.id, p.name]), before.parts.map(p => [p.id, p.name]));
  for (const m of [before, turned]) assert.deepEqual(evaluate(m, steps).model.parts.filter((p, i) => p !== m.parts[i]).map(p => p.name), ["Lid"]);
});

test("a step that has a spot gets another one when a change gives one, and keeps it otherwise", () => {
  const names = ["Rock"], first = { at: [0, 1, 0], facing: [0, 1, 0] } as Place, second = { at: [0.5, 0.5, 0], facing: [1, 0, 0] } as Place;
  const steps = applyPlan([], { add: [{ op: "push", where: "click" }] }, names, first), spot = (plan: Plan, place: Place) => { const [s] = applyPlan(steps, plan, names, place); return [s.at, s.facing]; };
  assert.deepEqual(spot({ change: [{ step: "push1", where: "click" }] }, second), [second.at, second.facing]);
  assert.deepEqual(spot({ change: [{ step: "push1", where: "click", distance: 0.3 }] }, second), [second.at, second.facing]);
  // Whoever writes a note has clicked somewhere, whatever the note is about.
  assert.deepEqual(spot({ change: [{ step: "push1", distance: 0.3 }] }, second), [first.at, first.facing]);
});

test("lines that share a part's material keep their colour", () => {
  const bytes = file([{ name: "Box", ...box(1) }, { name: "Lines", ...box(1) }], w => {
    w.json.materials = [{ name: "Wood", pbrMetallicRoughness: { baseColorFactor: [0.5, 0.3, 0.2, 1] } }];
    for (const m of w.json.meshes!) m.primitives[0].material = 0;
    w.json.meshes![1].primitives[0].mode = 1;
  });
  const { before, after } = edit(bytes, { add: [{ op: "recolor", color: "#0000ff" }] }), { json } = readGLB(saveModel(bytes, before, after)), colour = (i: number) => json.materials![json.meshes![i].primitives[0].material!].pbrMetallicRoughness!.baseColorFactor;
  assert.deepEqual([colour(0), colour(1)], [[0, 0, 1, 1], [0.5, 0.3, 0.2, 1]]);
});

test("an export keeps what the file says about itself and about a light, and adds nothing of its own", () => {
  const light = "KHR_materials_emissive_strength";
  for (const extras of ["license", { license: "CC-BY-4.0" }]) {
    const g = readGLB(bytesOf("rock"));
    Object.assign(g.json.asset, { extras });
    g.json.materials![0].extensions = { [light]: { emissiveStrength: 2, extras: { switch: 3 } } };
    const bytes = writeGLB(g), { before, after } = edit(bytes, { add: [{ op: "glow", strength: 4 }] }), { json } = readGLB(saveModel(bytes, before, after));
    assert.deepEqual(json.asset, g.json.asset);
    assert.deepEqual(json.materials![0].extensions![light], { emissiveStrength: 4, extras: { switch: 3 } });
  }
});

test("a part name that could mean two parts needs its exact spelling", () => {
  assert.throws(() => applyPlan([], { add: [{ op: "glow", part: "CAP" }] }, ["Cap", "cap"]), /Cap.*cap/);
});

test("turning an operation down to nothing leaves the original surface and shading", () => {
  const m = loadModel(bytesOf("rock"));
  for (const step of [
    ...["smooth", "roughen", "flatten", "round", "recolor"].map(op => ({ op, amount: 0 })),
    { op: "recolor", where: "top", amount: 0 }, { op: "lean", angle: 0 }, { op: "twist", angle: 0 },
    { op: "scale" }, { op: "taper", top: 1 }, { op: "push", where: "top", distance: 0 }, { op: "shade", where: "sides" },
  ]) {
    const { model } = evaluate(m, applyPlan([], { add: [step] }, ["Rock"]));
    assert.ok(model.parts[0] === m.parts[0], step.op);
  }
});

test("a direction given for a clicked spot has no say in how far it moves", () => {
  for (const op of ["push", "flatten"]) {
    const positions = (y: number) => run("crate", { add: [{ op, where: "click" }] }, { at: [0, 0.9, 0], facing: [0, y, 0] }).after.parts[1].position;
    const expected = positions(1);
    assert.ok(positions(2).every((v, i) => v === expected[i]), op);
  }
});

test("a clicked flatten stops at the requested height", () => {
  const source = loadModel(bytesOf("rock")), p = source.parts[0].position;
  let top = 1;
  for (let i = 1; i < p.length; i += 3) if (p[i] > p[top]) top = i;
  const { after, warnings } = edit(bytesOf("rock"), { add: [{ op: "flatten", where: "click", below: 0.2, depth: 0.2 }] },
    { at: [p[top - 1], p[top], p[top + 1]], facing: [0, 1, 0] });
  assert.ok(p.every((v, i) => after.parts[0].position[i] === v));
  assert.match(warnings, /nothing lies/);
});

test("null says nothing: a new step has the usual value there, and a change leaves what is there", () => {
  const [flat] = applyPlan([], { add: [{ op: "flatten", part: "Lid", where: null, amount: 0.3, depth: 0.5, above: null }] }, ["Box", "Lid"]);
  assert.deepEqual([flat.part, flat.where, flat.above, flat.values], ["Lid", "top", undefined, { amount: 0.3, depth: 0.5 }]);
  const [now] = applyPlan([flat], { change: [{ step: "flatten1", op: null, part: null, amount: null, depth: 0.2 }] }, ["Box", "Lid"]);
  assert.deepEqual(now, { ...flat, values: { amount: 0.3, depth: 0.2 } });
});

test("subdivided bone weights still add up to one in an exported GLB", () => {
  const w = new GlbWriter(readGLB(bytesOf("sprout"))), [part] = loadModel(bytesOf("sprout")).parts;
  const weights = (m: Model) => m.parts[0].rest.find(r => r.name === "WEIGHTS_0")!.array;
  const packed = Uint8Array.from(weights(loadModel(bytesOf("sprout"))), v => Math.round(v * 255));
  for (let i = 0; i < packed.length; i += 4) packed[i + 1] = 255 - packed[i];
  w.json.meshes![part.mesh].primitives[0].attributes.WEIGHTS_0 = w.add(packed, "VEC4", { normalized: true, target: 34962 });
  const bytes = w.finish(), { before, after } = edit(bytes, { add: [{ op: "twist" }] });
  const saved = weights(loadModel(saveModel(bytes, before, after)));
  for (let i = 0; i < saved.length; i += 4) near(saved[i] + saved[i + 1] + saved[i + 2] + saved[i + 3], 1, 1e-6, "weight");
});

test("an animated object that was scaled has its new size in the file, and its skeleton goes along", () => {
  const { bytes, saved, after } = run("sprout", { add: [{ op: "scale", size: 2 }, { op: "roughen", amount: 0.02 }] }), size = (m: Model) => { const { min, max } = new Body(m).bounds(); return max.map((v, i) => v - min[i]); };
  const again = loadModel(saved), { json } = readGLB(saved), [joint] = json.skins![0].joints, over = json.nodes!.findIndex(n => n.children?.includes(joint));
  size(again).forEach((v, i) => near(v, size(after)[i], 1e-4, "its size"));
  assert.deepEqual([json.nodes![over].name, json.nodes![over].matrix![0]], ["Scale", 2]);
  // The vertices themselves stay as large as the skeleton in the file has them.
  const wide = (m: Model) => Math.max(...m.parts[0].position), was = loadModel(bytes);
  near(wide(again), wide(was), wide(was) * 0.1, "what the bones carry");
  assert.ok(json.nodes!.some(n => n.name === "Scale" && n.children!.some(c => json.nodes![c].skin === 0)), "the node of the mesh grows along, or its shading is off");
  // With nothing but a scale, they are the asset's own data, so their shading does not have it twice.
  const uneven = loadModel(run("sprout", { add: [{ op: "scale", height: 2.5, width: 0.7 }] }).saved).parts[0];
  for (const k of ["position", "normal"] as const) assert.ok(raw(uneven[k]).equals(raw(was.parts[0][k])), k);
  // After one more step they are shaded as the edit left them, once their skeleton has scaled them.
  const tall = run("sprout", { add: [{ op: "scale", height: 2.5, width: 0.7 }, { op: "twist" }] });
  const shaded = ({ parts: [p] }: Model) => Array.from({ length: p.normal.length / 3 }, (_, v) => normalize(turn(p.toAsset, [0, 1, 2].map(k => p.normal[v * 3 + k] / p.toAsset[k * 5] ** 2) as Vec3))).flat();
  const shown = shaded(loadModel(tall.saved));
  assert.ok(shaded(tall.after).every((v, i) => Math.abs(v - shown[i]) < 1e-5), "the shading after a twist");
  // The normals of a morph target have no size, so they stay as they are.
  const w = new GlbWriter(readGLB(bytes));
  w.json.meshes![0].primitives[0].targets = [{ NORMAL: w.add(new Float32Array(was.parts[0].normal.length).fill(0.5), "VEC3", { target: 34962 }) }];
  const face = w.finish(), big = edit(face, { add: [{ op: "scale", size: 2 }, { op: "twist" }] });
  assert.ok(loadModel(saveModel(face, big.before, big.after)).parts[0].targets[0].NORMAL.every(v => v === 0.5), "the normals of a morph target");
});

test("a skinned mesh can appear from a holder scaled to zero in the first frame", () => {
  const w = new GlbWriter(readGLB(bytesOf("sprout"))), j = w.json;
  j.nodes!.push({ name: "Holder", scale: [0, 0, 0], children: [0] });
  j.scenes![0].nodes = [1, 5];
  const input = w.add(Float32Array.of(0, 1), "SCALAR", { bounds: true }), output = w.add(Float32Array.of(0, 0, 0, 1, 1, 1), "VEC3", {});
  const clip = { samplers: [{ input, output, interpolation: "STEP" }], channels: [{ sampler: 0, target: { node: 5, path: "scale" } }] };
  j.animations!.push(clip);
  const src = w.finish(), { before, after } = edit(src, { add: [{ op: "scale", height: 2 }] });
  const { nodes, animations } = readGLB(saveModel(src, before, after)).json;
  assert.deepEqual(animations!.at(-1), clip);
  assert.equal(nodes!.find(n => n.children?.includes(1))!.name, "Scale");
});

test("a skeleton that stands askew grows edit after edit without a sheared node, which no program shows", () => {
  // At 45 degrees; upright, but for the few digits that its file has; and upright with another way up for the edit.
  for (const [rotation, up] of [[[0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)]], [[-0.7071, 0, 0, 0.7071]], [[0, 0, 0, 1], [1, 1, 0]]] as [number[], Vec3?][]) {
    const g = readGLB(bytesOf("sprout")), nodes = g.json.nodes!;
    g.json.scenes![0].nodes = [0, nodes.push({ rotation, children: [1] }) - 1];
    let bytes = writeGLB(g);
    for (const more of [{ height: 2 }, { width: 1.5 }]) {
      const { before, after } = edit(bytes, { add: [{ op: "scale", ...more }] }, { up }), [was, now] = [after, loadModel(bytes = saveModel(bytes, before, after))].map(m => highest(m, "Sprout"));
      for (const { matrix: m } of readGLB(bytes).json.nodes!.slice(nodes.length)) for (const [a, b] of [[0, 4], [4, 8], [8, 0]]) near(m![a] * m![b] + m![a + 1] * m![b + 1] + m![a + 2] * m![b + 2], 0, 1e-5, "the angle of its axes");
      for (const k of [0, 1, 2]) { near(now.min[k], was.min[k], 1e-5, "its lower end"); near(now.max[k], was.max[k], 1e-5, "its upper end"); }
    }
  }
});

test("numbers that a file keeps small stay so, with the same values", () => {
  const w = new GlbWriter(readGLB(bytesOf("rock"))), uv = loadModel(bytesOf("rock")).parts[0].rest[0].array;
  w.json.meshes![0].primitives[0].attributes.TEXCOORD_0 = w.add(Uint16Array.from(uv, v => Math.round((v - Math.floor(v)) * 65535)), "VEC2", { target: 34962, normalized: true });
  const bytes = w.finish(), { before, after } = edit(bytes, { add: [{ op: "roughen" }] }), [places] = after.parts[0].rest, [saved] = loadModel(saveModel(bytes, before, after)).parts[0].rest;
  assert.ok(places.array.length > uv.length);
  assert.deepEqual([saved.integer, saved.normalized, saved.array.length], ["u16", true, places.array.length]);
  saved.array.forEach((v, i) => near(v, places.array[i], 1e-5, "a place on the picture"));
});

test("a leaf with a front and a back that are lit alike stays so", () => {
  // All normals point up, as trees have them so that the crown is lit as one. The two faces at each corner cancel out.
  const side = [0, 0, 0, 0.3, 0.1, 0.1, 0.1, 1, 0.6, -0.2, 0.9, 0.5], position = [...side, ...side];
  const bytes = file([{ name: "Leaf", position, index: [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6] }], w => { w.json.meshes![0].primitives[0].attributes.NORMAL = w.add(Float32Array.from(position, (_, i) => Number(i % 3 === 1)), "VEC3", { target: 34962 }); });
  for (const step of [{ op: "lean", angle: 5 }, { op: "taper", top: 0.8 }, { op: "twist" }, { op: "roughen", amount: 0.01 }]) {
    const { normal } = edit(bytes, { add: [step] }).after.parts[0];
    for (let i = 1; i < normal.length; i += 3) assert.ok(normal[i] > 0.7, step.op);
  }
});

test("no side is without a direction for its bumps", () => {
  // No area on the picture, and tangents along the normal, as some programs write them for a side that was pulled out.
  const flat = box(2), n = flat.position.length / 3, up = Array.from({ length: n }, () => [0, 1, 0]);
  const bytes = file([{ name: "Box", ...flat }], w => Object.assign(w.json.meshes![0].primitives[0].attributes, {
    NORMAL: w.add(Float32Array.from(up.flat()), "VEC3", { target: 34962 }), TANGENT: w.add(Float32Array.from(up.flatMap(v => [...v, 1])), "VEC4", { target: 34962 }), TEXCOORD_0: w.add(new Float32Array(n * 2), "VEC2", { target: 34962 }) }));
  const upright = ({ parts }: Model) => { for (const { normal, tangent } of parts) for (let v = 0; v < normal.length / 3; v++) {
    const [x, y, z] = tangent!.subarray(v * 4);
    near(Math.hypot(x, y, z), 1, 1e-4, `the length at vertex ${v}`); near(x * normal[v * 3] + y * normal[v * 3 + 1] + z * normal[v * 3 + 2], 0, 1e-4, `along the normal at vertex ${v}`);
  } };
  upright(edit(bytes, { add: [{ op: "roughen", amount: 0.1 }] }).after);
  // Halfway between two corners of a round cap, the blend of their tangents leans out of the surface.
  const round = loadModel(bytesOf("mushroom"));
  for (const p of round.parts) p.tangent = Float32Array.from(Array.from({ length: p.normal.length / 3 }, (_, v) => { const [x, y, z] = p.normal.subarray(v * 3); return [...normalize([y * 3 - z * 2, z - x * 3, x * 2 - y]), 1]; }).flat());
  for (const step of [{ op: "taper" }, { op: "recolor", where: "top" }]) upright(evaluate(round, applyPlan([], { add: [step] }, partsOf(round))).model);
});
