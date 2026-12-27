// The edit engine on the sample game's files: what an edit may change in a GLB, and what a plan may ask for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describe, partFacts } from "../asset/describe.ts";
import { GlbWriter, readGLB, writeGLB, type Glb } from "../asset/glb.ts";
import { Body, cross, loadModel, normalize, saveModel, type Model, type Vec3 } from "../asset/model.ts";
import { applyPlan, evaluate, measureChange, PlanError, type Plan } from "../asset/plan.ts";
import { boxOf, bytesOf, NAMES, partsOf, placesOf, raw, run } from "./samples.ts";

const near = (a: number, b: number, by: number, what: string) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b}`);

test("an edit turns a file's own shading with the surface and doesn't make it anew", () => {
  // The normals of the lantern are up to 36 degrees from the plain ones of its faces.
  const before = loadModel(bytesOf("lantern"));
  for (const p of before.parts) p.tangent = Float32Array.from({ length: p.normal!.length / 3 * 4 }, (_, i) => { const [x, y, z] = p.normal!.subarray((i >> 2) * 3); return i % 4 === 3 ? -1 : normalize(cross([x, y, z], [0.6, 0.1, 0.8]))[i % 4]; });
  // On the vertices, as in a file with a single node.
  before.rigged = false;
  const grown = (step: Record<string, number>) => evaluate(before, applyPlan([], { add: [{ op: "scale", ...step }] }, partsOf(before))).model.parts;
  for (const [i, p] of grown({ size: 2 }).entries()) {
    assert.deepEqual(p.normal, before.parts[i].normal);
    assert.deepEqual(p.tangent, before.parts[i].tangent);
  }
  // A stretch has one right answer, also for a part whose node mirrors it and sets its x axis upright.
  before.parts[1].toAsset = [0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1];
  for (const [i, { name, normal, tangent }] of grown({ height: 1.5 }).entries()) for (let v = 0; v < normal!.length / 3; v++) {
    const was = before.parts[i], up = i === 1 ? 0 : 1, right = (n: Float32Array, t: Float32Array) => n[v * 3] * t[v * 4] + n[v * 3 + 1] * t[v * 4 + 1] + n[v * 3 + 2] * t[v * 4 + 2];
    for (const [now, old, size, by] of [[normal!, was.normal!, 3, 1 / 1.5], [tangent!, was.tangent!, 4, 1.5]] as const)
      normalize([0, 1, 2].map(k => old[v * size + k] * (k === up ? by : 1))).forEach((x, k) => near(now[v * size + k], x, 1e-5, `${name} ${size}`));
    near(right(normal!, tangent!), right(was.normal!, was.tangent!), 1e-6, "still at a right angle");
  }
  // In 8 bits the angle is never quite right, and some programs write a tangent along the normal.
  for (const p of before.parts) p.tangent = p.tangent!.map((v, i) => i % 4 === 3 ? 1 : i % 8 < 4 ? Math.round(v * 127) / 127 : p.normal![(i >> 2) * 3 + i % 4]);
  for (const { name, normal, tangent } of grown({ height: 5, width: 0.2 })) for (let v = 0; v < normal!.length / 3; v++) {
    const n = normal!.subarray(v * 3, v * 3 + 3), [x, y, z, side] = tangent!.subarray(v * 4);
    near(n[0] * x + n[1] * y + n[2] * z, 0, 1e-6, `${name}, along the normal at ${v}`); near(Math.hypot(x, y, z), 1, 1e-6, `${name}, the length at ${v}`); assert.equal(side, 1);
  }
});

test("an edited file keeps everything the edit does not mention", () => {
  const jobs: [string, Plan, string[]][] = [
    // The base under the post stays, and what is on the post goes up.
    ["lantern", { add: [{ op: "scale", part: "Post", height: 1.2 }] }, ["Post", "Lamp", "Cap"]],
    ["crate", { add: [{ op: "recolor", part: "Lid", color: "#203070" }] }, ["Lid"]],
    ["sprout", { add: [{ op: "shade", lightness: 0.3 }, { op: "scale", width: 1.4 }] }, ["Sprout"]],
    ["mushroom", { add: [{ op: "finish", part: "Cap", shine: 0.8 }] }, ["Cap"]],
  ];
  for (const [name, plan, touched] of jobs) {
    // With a chunk, an extension and extras that no editor has heard of.
    const plain = readGLB(bytesOf(name));
    plain.json.extensionsUsed = [...plain.json.extensionsUsed ?? [], "ACME_secret"];
    plain.json.extensions = { ACME_secret: { deep: [1, { two: 3 }] } };
    plain.json.nodes![0] = { ...plain.json.nodes![0], extras: { tag: "keep me" } } as (typeof plain.json.nodes & object)[number];
    const source = writeGLB({ ...plain, extra: [{ type: 0x41524c58, data: new Uint8Array([9, 8, 7, 6, 5]) }] });
    const before = loadModel(source), after = evaluate(before, applyPlan([], plan, partsOf(before))).model;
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
    const { after, saved } = run(name, { add: [{ op: "scale", height: 1.4 }, { op: "recolor", color: "#4f7a28", amount: 0.5 }, { op: "finish", shine: 0.7 }] }), again = loadModel(saved);
    for (const [i, p] of after.parts.entries()) {
      const q = again.parts[i], [a, b] = [p, q].map(placesOf);
      for (const [v, x] of a.entries()) near(b[v], x, 1e-6, `${name}: a place`);
      if (!p.bones) assert.ok(raw(q.normal).equals(raw(p.normal)), name);
      assert.ok(Math.abs(q.look.roughness - p.look.roughness) < 1e-6);
      assert.deepEqual([q.color, q.look.color, q.index], [p.color, p.look.color, p.index]);
    }
  }
});

test("a refusal names the step, the value and what is allowed, and its example passes", () => {
  const parts = partsOf(loadModel(bytesOf("lantern")));
  const bad: [Record<string, unknown>, string, RegExp][] = [
    [{ op: "scael" }, "op", /scale, recolor/], [{ op: "scale", height: 9 }, "height", /0.1 to 5/], [{ op: "recolor", where: "top" }, "where", /color, amount, part/],
    [{ op: "scale", part: "Roof" }, "part", /Cap/], [{ op: "recolor", color: "green" }, "color", /#/], [{ op: "glow", strength: null, light: 1 }, "light", /strength/], [{ op: "shade", lightness: "dark" }, "lightness", /-1 to 1/],
  ];
  for (const [written, field, allowed] of bad) {
    try { applyPlan([], { add: [{ op: "finish" }, written as { op: string }] }, parts); assert.fail("accepted " + JSON.stringify(written)); } catch (e) {
      assert.ok(e instanceof PlanError, String(e));
      const [p] = e.problems;
      assert.equal(p.field, field); assert.match(p.step, /^step 2/); assert.match(p.allowed!, allowed);
      assert.ok(p.message.includes(field) || p.message.includes(String(written[field])), p.message);
      assert.doesNotThrow(() => applyPlan([], { add: [p.example as { op: string }] }, parts), JSON.stringify(p.example));
    }
  }
  const steps = applyPlan([], { add: [{ op: "scale" }] }, parts);
  // A change, a removal and a field that is no list, on an object with steps and on one without.
  const wrong: [object, string, RegExp][] = [
    [{ change: [{ step: "scale9", size: 1 }] }, "step", /scale9/], [{ change: [{ step: "scale1", size: 9 }] }, "size", /size is 9.*0.1 to 5.*"size":5/s],
    [{ change: [{ step: "scale1", op: "glow" }] }, "op", /scale1 is a scale.*Remove it/], [{ change: [{ step: "scale1", op: "finish", size: 0.3 }] }, "op", /"op":"finish"/], [{ change: [{ step: "scale1", op: "melt" }] }, "op", /is a scale/],
    [{ change: [{ step: "scale1", depth: 0.5 }] }, "depth", /no value called "depth"/], [{ change: [{ step: "scale1", part: "Roof" }] }, "part", /no part "Roof"/],
    [{ change: ["scale1"] }, "change", /object/], [{ remove: ["glow1"] }, "remove", /no step "glow1"/], [{ add: [null] }, "", /object/],
    [{ add: { op: "scale" } }, "add", /list/], [{ change: { step: "scale1" } }, "change", /list/], [{ remove: "scale1" }, "remove", /list/],
  ];
  for (const list of [steps, []]) for (const [plan, field, says] of wrong) {
    try { applyPlan(list, plan, parts); assert.fail("accepted " + JSON.stringify(plan)); } catch (e) {
      assert.ok(e instanceof PlanError, String(e));
      const [p] = e.problems, x = p.example as Record<string, unknown>;
      if (list === steps) { assert.equal(p.field ?? "", field); assert.match(e.message, says); }
      assert.doesNotThrow(() => applyPlan(list, x.op ? { add: [x as { op: string }] } : x.step ? { change: [x as { step: string }] } : x, parts), `${JSON.stringify(plan)}: ${JSON.stringify(x)}`);
    }
  }
  assert.equal(applyPlan(steps, { change: [{ step: "scale1", op: "scale", size: 0.3 }] }, parts)[0].values.size, 0.3);
  assert.deepEqual([steps.length, steps[0].values.size], [1, 1]);
});

test("one bad step means no step at all", () => {
  const model = loadModel(bytesOf("rock")), steps = applyPlan([], { add: [{ op: "glow" }] }, partsOf(model)), copy = structuredClone(steps);
  assert.throws(() => applyPlan(steps, { remove: ["glow1"], add: [{ op: "shade" }, { op: "shade", lightness: 7 }] }, partsOf(model)), PlanError);
  assert.deepEqual(steps, copy);
});

test("a step works on what is the height for its own way up", () => {
  const model = loadModel(bytesOf("lantern")), size = (up?: Vec3) => { const { min, max } = boxOf(evaluate(model, applyPlan([], { add: [{ op: "scale", height: 2 }] }, partsOf(model), up)).model); return max.map((v, k) => v - min[k]); }, { min, max } = boxOf(model), was = max.map((v, k) => v - min[k]);
  for (const [up, k] of [[undefined, 1], [[1, 0, 0], 0], [[0, 0, -3], 2]] as [Vec3 | undefined, number][]) size(up).forEach((v, i) => near(v, was[i] * (i === k ? 2 : 1), 1e-5, `up ${up}, along ${i}`));
});

test("a file that can't be edited is refused with the reason, and only its bad meshes are left out", () => {
  const glb: Glb = readGLB(bytesOf("crate"));
  glb.json.meshes![0].primitives[0].extensions = { KHR_draco_mesh_compression: {} };
  const model = loadModel(writeGLB(glb));
  assert.equal(model.parts.length, 1);
  assert.match(model.skipped[0], /Draco/);
  // A compression that nobody here has heard of only shows by its points, which are nowhere in the file.
  const packed = readGLB(bytesOf("crate"));
  delete packed.json.accessors![packed.json.meshes![0].primitives[0].attributes.POSITION].bufferView;
  assert.deepEqual(loadModel(writeGLB(packed)).skipped, ["Box is compressed in a way that can't be read here"]);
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
const edit = (bytes: Uint8Array, plan: Plan, up?: Vec3) => { const before = loadModel(bytes), r = evaluate(before, applyPlan([], plan, partsOf(before), up)); return { before, after: r.model, warnings: r.warnings.map(w => w.message).join() }; };

test("faces of a file without normals stay flat when it is scaled or painted", () => {
  const bytes = file([{ name: "Fold", position: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], index: [0, 1, 2, 0, 3, 1] }]);
  for (const step of [{ op: "scale", size: 2 }, { op: "scale", height: 2 }, { op: "recolor" }]) {
    const { before, after } = edit(bytes, { add: [step] }), saved = saveModel(bytes, before, after);
    assert.ok(saved !== bytes && !("NORMAL" in readGLB(saved).json.meshes![0].primitives[0].attributes), step.op);
  }
});

test("textures that hide a change are named", () => {
  const glb = readGLB(bytesOf("crate"));
  for (const m of glb.json.materials!) { Object.assign(m.pbrMetallicRoughness ??= {}, { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 0 } }); m.emissiveTexture = { index: 0 }; }
  const bytes = writeGLB(glb);
  assert.match(edit(bytes, { add: [{ op: "finish", shine: 0 }] }).warnings, /texture for shine/);
  for (const m of glb.json.materials!) m.emissiveFactor = [1, 1, 1];
  assert.match(edit(writeGLB(glb), { add: [{ op: "shade", lightness: -1 }] }).warnings, /have a light of its own/);
  assert.match(edit(bytes, { add: [{ op: "glow", strength: 5 }] }).warnings, /have a picture for the glow, and what is black in it stays dark/);
  assert.equal(edit(bytes, { add: [{ op: "glow", strength: 0 }] }).warnings, "");
  for (const more of [{ lightness: 0.5 }, { colorfulness: -1 }, { lightness: -0.2, colorfulness: -0.5 }]) assert.match(edit(bytes, { add: [{ op: "shade", ...more }] }).warnings, /can't get lighter than the picture is, paler/);
  assert.equal(edit(bytes, { add: [{ op: "shade", lightness: -0.5 }] }).warnings, "");
  // What only the texture knows is not said as a fact.
  const says = (source: Uint8Array) => describe("crate", partFacts(loadModel(source)), [], []);
  assert.match(says(bytes), /height, a picture( tinted #\w+)?, whose light and dark stay under a new colour, shine and metal from a texture/); assert.doesNotMatch(says(bytes), /matte|metal,/); assert.match(says(bytesOf("crate")), /height, #\w+, matte .*, not metal/);
  const many = file(Array.from({ length: 8 }, (_, i) => ({ name: "Plank" + i, ...box(1, 1, [i, 0, 0]) })), ({ json }) => { json.materials = [{ extensions: { KHR_materials_unlit: {} } }]; for (const m of json.meshes!) m.primitives[0].material = 0; });
  assert.match(edit(many, { add: [{ op: "glow" }] }).warnings, /^Plank0, Plank1, Plank2 and 5 more have an unlit material/);
  // Paint hides the picture's own colours only as far as it goes, also paint that was shaded or lies over colours of the corners.
  const dyed = new GlbWriter(readGLB(bytes)), { attributes } = dyed.json.meshes![0].primitives[0];
  attributes.COLOR_0 = dyed.add(Float32Array.from({ length: dyed.json.accessors![attributes.POSITION].count * 4 }, (_, i) => i % 4 === 3 ? 1 : 1 / (1 + (i >> 2) % 3)), "VEC4", { target: 34962 });
  for (const source of [bytes, dyed.finish()]) for (const color of ["#808080", "#ff0000", "#010101", "#000000"]) for (const [amount, says] of [[1, /^$/], [0.5, /^Box, Lid have a picture texture/]] as const)
    for (const more of [{ colorfulness: -1 }, { lightness: 0.5 }]) assert.match(edit(source, { add: [{ op: "recolor", color, amount }, { op: "shade", lightness: -0.2 }, { op: "shade", ...more }] }).warnings, says, `${color} ${amount}`);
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

test("sparse data is read, and a part scaled to nothing keeps nobody else from changing", () => {
  const bytes = file([{ name: "Box", ...box(1) }, { name: "Helper", ...box(1), node: { scale: [0, 0, 0] } }], w => {
    const view = (data: Uint8Array) => { w.add(new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4), "SCALAR"); return w.json.accessors!.pop()!.bufferView!; };
    const indices = view(new Uint8Array(Uint32Array.from([2]).buffer)), values = view(new Uint8Array(Float32Array.from([0, 0.5, 0]).buffer));
    w.json.meshes![0].primitives[0].targets = [{ POSITION: w.json.accessors!.push({ componentType: 5126, count: 24, type: "VEC3", sparse: { count: 1, indices: { bufferView: indices, componentType: 5125 }, values: { bufferView: values } } }) - 1 }];
  });
  const { before, after } = edit(bytes, { add: [{ op: "scale", part: "Box", height: 2 }] });
  assert.deepEqual([...before.parts[0].targets[0].POSITION!.subarray(3, 9)], [0, 0, 0, 0, 0.5, 0]);
  near(after.parts[0].targets[0].POSITION![7], 1, 1e-6, "what a moving face moves by grows with it");
  assert.match(before.skipped.join(), /Helper is scaled to nothing/);
});

test("a face that moves is measured as the file shows it, and one that only moves farther has changed", () => {
  // A sheet on the ground whose middle a clip lifts by 1, and a box that is shown half way up to where its face goes.
  const lifted = (w: GlbWriter, i: number, by: number[]) => { w.json.meshes![i].primitives[0].targets = [{ POSITION: w.add(Float32Array.from(by), "VEC3", { target: 34962 }) }]; };
  const sheet = edit(file([{ name: "Sheet", position: [0, 0, 0, 1, 0, 0, 0, 0, 1], index: [0, 1, 2] }], w => lifted(w, 0, [0, 0, 0, 0, 1, 0, 0, 0, 0])), { add: [{ op: "scale", height: 2 }] });
  assert.deepEqual(measureChange(sheet.before, sheet.after).partsChanged, ["Sheet"]);
  for (const place of ["node", "mesh"] as const) {
    const bytes = file([{ name: "Box", ...box(1) }, { name: "Other", ...box(1), node: { translation: [9, 0, 0] } }], w => { lifted(w, 0, box(1).position.map((_, i) => i % 3 === 1 ? 2 : 0)); Object.assign(place === "node" ? w.json.nodes![0] : w.json.meshes![0], { weights: [0.5] }); });
    const { before, after } = edit(bytes, { add: [{ op: "scale", part: "Box", height: 3 }] }), shown = (m: Model) => partFacts(m).parts[0];
    // It is shown from 0.5 to 1.5, and its lower end stays there: 0.5 to 3.5.
    const y = after.parts[0].position.map((v, i) => v + after.parts[0].targets[0].POSITION![i] / 2).filter((_, i) => i % 3 === 1);
    near(Math.min(...y), 0.5, 1e-6, `${place}: its lower end`); near(Math.max(...y), 3.5, 1e-6, `${place}: its upper end`);
    assert.deepEqual([shown(before).size, shown(after).size, new Body(after).bounds().max[1]], [[1, 1, 1], [1, 3, 1], 3.5]);
  }
});

test("joints and hinges that stay behind are named", () => {
  assert.match(run("sprout", { add: [{ op: "scale", part: "Sprout", height: 2 }] }).warnings.map(w => w.message).join(), /bones move Sprout/);
  assert.equal(run("sprout", { add: [{ op: "scale", size: 2 }] }).warnings.length, 0);
  const glb = readGLB(bytesOf("crate"));
  glb.json.animations = [{ channels: [{ sampler: 0, target: { node: glb.json.nodes!.findIndex(n => n.name === "Lid"), path: "rotation" } }], samplers: [] }] as never;
  assert.equal(edit(writeGLB(glb), { add: [{ op: "scale", size: 2 }] }).warnings, "", "the whole crate takes the hinge along");
  // The lid goes up with the body of the crate, and its hinge does not.
  const below = loadModel(writeGLB(glb)).parts.map(p => p.name).filter(n => n !== "Lid" && /moves Lid/.test(edit(writeGLB(glb), { add: [{ op: "scale", part: n, height: 1.5 }] }).warnings));
  assert.ok(below.length, "a part under the lid");
  // A thing of one part, by where it has its hinge: a door at its side, a coin in its middle, a mill on its foot. What slides or moves its face has none.
  const hung = (at: number[], step: object, path = "rotation") => edit(file([{ name: "Thing", ...box(1, 1, at) }], ({ json }) => { json.animations = [{ channels: [{ sampler: 0, target: { node: 0, path } }], samplers: [] }] as never; }), { add: [{ op: "scale", part: "Thing", ...step }] }).warnings;
  for (const [at, step, path] of [[[0.5, 0.5, 0], { width: 2 }], [[0, 0, 0], { size: 2 }], [[0, 0, 0], { size: 2 }, "scale"]] as [number[], object, string?][]) assert.match(hung(at, step, path), /moves Thing around a point that stays where it was/, JSON.stringify([at, step]));
  for (const [at, step, path] of [[[0.5, 0.5, 0], { height: 2 }], [[0, 0, 0], { width: 2 }], [[0, 0.5, 0], { size: 2 }], [[0.001, 0.5, 0], { size: 0.5 }], [[0, 0, 0], { size: 2 }, "weights"], [[0.5, 0.5, 0], { width: 2 }, "translation"]] as [number[], object, string?][]) assert.equal(hung(at, step, path), "", JSON.stringify([at, step]));
  // A scene can name a node that has another one above it, which is not shown then and moves nothing.
  const inside = new GlbWriter(readGLB(file([{ name: "Thing", ...box(1) }])));
  inside.json.animations = [{ channels: [{ target: { node: inside.json.nodes!.push({ children: [0] }) - 1, path: "rotation" } }] }];
  assert.equal(edit(inside.finish(), { add: [{ op: "scale", part: "Thing", size: 2 }] }).warnings, "");
});

test("in an object of another size, what a game turns or slides by itself goes on doing so in its new size", () => {
  // The wheel's node is in its middle, the string is made of lines, and the lamp is an empty node.
  const car = file([{ name: "Body", ...box(1, 1, [0, 0.8, 0]) }, { name: "Wheel", ...box(1, 0.6), node: { translation: [0, 0.3, 0] } }, { name: "String", ...box(1) }], ({ json }) => { json.meshes![2].primitives[0].mode = 1; json.scenes![0].nodes!.push(json.nodes!.push({ name: "Lamp", translation: [0, 1, 0] }) - 1); });
  const driven = (bytes: Uint8Array) => { const glb = readGLB(bytes); Object.assign(glb.json.nodes![1], { rotation: [1, 0, 0, 0], translation: [0, 0.3, 5] }); return boxOf(loadModel(writeGLB(glb)), "Wheel"); };
  const { before, after, warnings } = edit(car, { add: [{ op: "scale", size: 2 }, { op: "scale", height: 1.5 }] }), saved = saveModel(car, before, after), { json } = readGLB(saved), [was, now] = [car, saved].map(driven);
  for (const [k, by] of [2, 3, 2].entries()) for (const end of ["min", "max"] as const) near(now[end][k], was[end][k] * by, 1e-5, `${end} ${k}`);
  assert.deepEqual([warnings, json.scenes![0].nodes!.map(n => json.nodes![n].children)], ["", [[0, 1, 2, 3]]]);
  // Games also take the meshes out of a file whose nodes all stand at one place, to show a hundred of its trees.
  const tree = file([{ name: "Trunk", ...box(1) }, { name: "Crown", ...box(1, 2) }]), big = edit(tree, { add: [{ op: "scale", size: 2 }] });
  assert.equal(readGLB(saveModel(tree, big.before, big.after)).json.nodes!.length, 2);
});

test("lighter and darker by the same amount look like the same step, for light and dark colours", () => {
  for (const name of ["rock", "lantern"]) for (const l of [0.1, 0.3]) {
    const mean = (lightness: number) => { const { after } = run(name, { add: [{ op: "shade", lightness }] }), c = after.parts[0].look.color; return Math.sqrt(0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]); };
    assert.ok(mean(l) - mean(0) > l * 0.3, `${name} +${l}`);
    assert.ok(mean(-l) < mean(0) * (1 - l * 0.9), `${name} -${l}`);
  }
});

test("a part gets a new size without bending what only touches it", () => {
  const chest = file([{ name: "Box", ...box(4, 1, [0, 0.5, 0]) }, { name: "Lid", ...box(4), node: { scale: [1, 0.2, 1], translation: [0, 1.1, 0] } }]);
  for (const step of [{ width: 1.4 }, { size: 0.6 }, { height: 2 }]) {
    const { before, after } = edit(chest, { add: [{ op: "scale", ...step, part: "Lid" }] });
    assert.equal(after.parts[0], before.parts[0], "the box");
    assert.notEqual(after.parts[1], before.parts[1], "the lid");
  }
  const wide = edit(chest, { add: [{ op: "scale", part: "Box", width: 1.4 }] });
  assert.equal(wide.after.parts[1], wide.before.parts[1], "the lid on a box that only gets wider");
});

test("what stands on a part that gets taller goes up with it, and what hangs grows downwards", () => {
  // The mushroom's cap reaches down over the top of its stem.
  for (const [asset, part, above] of [["lantern", "Post", ["Lamp", "Cap"]], ["mushroom", "Stem", ["Cap"]]] as const) {
    const { before, after } = run(asset, { add: [{ op: "scale", part, height: 1.5 }] }), { min, max } = boxOf(before, part), [was, now] = [before, after].map(m => (name: string) => m.parts.find(p => p.name === name)!);
    for (const name of above) { const [a, b] = [was(name), now(name)].map(placesOf); for (const [i, v] of a.entries()) near(b[i] - v, i % 3 === 1 ? (max[1] - min[1]) / 2 : 0, 1e-5, `${name} on ${part}`); }
    assert.equal(now("Base"), was("Base"));
  }
  const slab = (name: string, x: number, y: number, w: number, h: number) => ({ name, ...box(2), node: { scale: [w, h, 0.2], translation: [x, y, 0] } });
  const { before, after } = edit(file([slab("Pole", 0, 1.5, 0.2, 3), slab("Arm", 1, 3.1, 2.2, 0.2), slab("Sign", 1.8, 2.6, 0.2, 0.8)]), { add: [{ op: "scale", part: "Sign", height: 1.5 }] }), sign = boxOf(after, "Sign");
  near(sign.max[1], 3, 1e-5, "the upper end of the sign"); near(sign.min[1], 1.8, 1e-5, "its lower end");
  for (const i of [0, 1]) assert.equal(after.parts[i], before.parts[i]);
  // A taller pole takes the arm along, and with it the sign and the bell under that. A bush below stays on the ground.
  const street = edit(file([slab("Pole", 0, 1.5, 0.2, 3), slab("Arm", 1, 3.1, 2.2, 0.2), slab("Sign", 1.8, 2.6, 0.2, 0.8), slab("Bell", 1.8, 2.1, 0.1, 0.2), slab("Bush", 1.8, 0.5, 1, 1)]), { add: [{ op: "scale", part: "Pole", height: 1.5 }] });
  for (const [name, by] of [["Arm", 1.5], ["Sign", 1.5], ["Bell", 1.5], ["Bush", 0]] as const) near(boxOf(street.after, name).min[1] - boxOf(street.before, name).min[1], by, 1e-5, name);
});

test("two legs of a table get different heights one after the other, in either order", () => {
  const slab = (name: string, x: number, y: number, w: number, h: number) => ({ name, ...box(1), node: { scale: [w, h, 0.2], translation: [x, y, 0] } });
  const table = file([slab("Foot", -1, 0.1, 0.2, 0.2), slab("Leg", -1, 0.6, 0.2, 0.8), slab("Other", 1, 0.5, 0.2, 1), slab("Top", 0, 1.05, 2.4, 0.1)]);
  const add = [{ op: "scale", part: "Foot", height: 2 }, { op: "scale", part: "Other", height: 1.4 }];
  for (const steps of [add, [...add].reverse()]) near(boxOf(edit(table, { add: steps }).after, "Top").min[1], 1.4, 1e-5, "the top on the higher leg");
  // A bin that gets taller and slimmer beside the edge of the top does not touch it, neither before nor after.
  const room = file([slab("Leg", 0, 0.5, 0.2, 1), slab("Top", 0, 1.05, 2, 0.1), slab("Bin", 1.2, 0.3, 0.6, 0.6)]);
  assert.equal(boxOf(edit(room, { add: [{ op: "scale", part: "Bin", height: 2, width: 0.5 }] }).after, "Top").min[1], boxOf(edit(room, {}).after, "Top").min[1]);
});

test("parts side by side at one height don't stand on each other", () => {
  // In centimetres below a node that makes metres of them, as many programs write it: the sums of such numbers are not exact.
  const fence = file([1, 2, 3].map(i => ({ name: "Plank" + i, position: [0, 44, 0, 20, 44, 0, 20, 91, 0, 0, 91, 0].map((v, k) => k % 3 ? v : v + 21 * i), index: [0, 1, 2, 0, 2, 3] })), ({ json }) => { json.scenes![0].nodes = [json.nodes!.push({ scale: [0.01, 0.01, 0.01], children: [0, 1, 2] }) - 1]; });
  const { before, after } = edit(fence, { add: [{ op: "scale", part: "Plank2", height: 1.5 }] });
  assert.deepEqual(after.parts.map((p, i) => p === before.parts[i]), [true, false, true]);
  // A wall with a roof on it, and a door in it that gets taller.
  const slab = (name: string, y: number, z: number, h: number) => ({ name, ...box(1), node: { scale: [2, h, 0.1], translation: [0, y, z] } });
  const house = edit(file([slab("Wall", 1.5, 0, 3), slab("Roof", 3.1, 0, 0.2), slab("Door", 1, 0.1, 2)]), { add: [{ op: "scale", part: "Door", height: 1.2 }] });
  assert.deepEqual(house.after.parts.map((p, i) => p === house.before.parts[i]), [true, true, false]);
});

test("a table's top goes up with the first leg that grows, and down with the last one that shrinks", () => {
  const block = (name: string, x: number, y: number, z: number, w: number, h: number) => ({ name, ...box(1), node: { scale: [w, h, w], translation: [x, y, z] } });
  const legs = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, z], i) => block("Leg" + i, x, 0.5, z, 0.2, 1)), table = file([...legs, block("Top", 0, 1.1, 0, 2.4, 0.2), block("Vase", 0, 1.4, 0, 0.2, 0.4)]);
  for (const [height, first, last] of [[1.5, 0.5, 0.5], [0.5, 0, -0.5]]) for (const [count, by] of [[1, first], [3, first], [4, last]]) {
    const { before, after } = edit(table, { add: legs.slice(0, count).map(({ name }) => ({ op: "scale", part: name, height })) });
    for (const name of ["Top", "Vase"]) near(boxOf(after, name).min[1] - boxOf(before, name).min[1], by, 1e-6, `${name}, with ${count} legs times ${height}`);
  }
  // Legs of different heights: it lies on the highest one.
  const { after } = edit(table, { add: legs.map(({ name }, i) => ({ op: "scale", part: name, height: [0.8, 0.6, 0.7, 0.5][i] })) });
  near(boxOf(after, "Top").min[1], 0.8, 1e-6, "the top on the highest leg");
});

test("a part of another height takes along what stands on it or hangs from it, as far as that goes, and nothing beside it", () => {
  type Slabs = Record<string, [left: number, right: number, low: number, high: number]>;
  const table: Slabs = { Foot: [0, 0.3, 0, 0.2], Leg: [0, 0.3, 0.2, 1], Other: [1.5, 1.8, 0, 1], Top: [0, 1.8, 1, 1.1], Vase: [0.8, 1, 1.1, 1.4] };
  const shelves: Slabs = { Left: [0, 0.1, 0, 2.5], Right: [1, 1.1, 0, 2.5], Cabinet: [-0.8, 0, 0, 1.3], Shelf: [0.1, 1, 1, 1.1], Book: [0.1, 0.3, 1.1, 1.5], Lid: [0, 1.1, 2.5, 2.6] };
  const street: Slabs = { Pole: [0, 0.2, 0, 3], Arm: [0, 2, 3, 3.2], Sign: [1.5, 1.9, 2.2, 3], Bell: [1.6, 1.8, 2, 2.2], Bush: [1.2, 2.2, 0, 1] };
  // The room is one part, with a floor of its own thickness. So the boxes in it are all inside that of the room.
  const room: Slabs = { Room: [0, 5, -0.2, 3], Chair: [1, 1.5, 0, 0.9], Cushion: [1, 1.5, 0.9, 1] };
  // The same with a tree on a hill, a low bed, a shelf and a sofa in one piece. The top of the back is no place for the pillow.
  const hill: Slabs = { Hill: [-20, 20, -1, 3], Trunk: [2, 2.3, 0.9, 2.5], Crown: [1, 3.3, 2.3, 4.5] }, bed: Slabs = { Frame: [0, 1.6, 0, 0.5], Mattress: [0.05, 1.55, 0.3, 0.5], Pillow: [0.1, 0.7, 0.5, 0.62] };
  const shelf: Slabs = { Shelf: [0, 1, 0, 2], Vase: [0.1, 0.25, 1.4, 1.6], Flowers: [0.08, 0.27, 1.55, 1.85] }, sofa: Slabs = { Sofa: [0, 2, 0, 0.8], Seat: [0.2, 1, 0.4, 0.55], Pillow: [0.22, 0.6, 0.55, 0.85] };
  // The board between the legs ends level with them. The seat hangs from both ropes, and the flowers stand in a pot that hangs.
  const desk: Slabs = { Left: [0, 0.06, 0, 0.72], Right: [1.54, 1.6, 0, 0.72], Board: [0.06, 1.54, 0.62, 0.72], Top: [0, 1.6, 0.72, 0.76] };
  const swing: Slabs = { Post: [0, 0.1, 0, 2.4], Beam: [0, 2.1, 2.4, 2.5], Left: [0.7, 0.72, 0.5, 2.4], Right: [1.38, 1.4, 0.5, 2.4], Seat: [0.65, 1.45, 0.45, 0.5] };
  const basket: Slabs = { Post: [0, 0.1, 0, 3], Arm: [0, 1.2, 3, 3.1], Left: [0.7, 0.72, 1.8, 3], Right: [1, 1.02, 1.8, 3], Pot: [0.68, 1.04, 1.5, 1.8], Flowers: [0.69, 1.03, 1.7, 2.1] };
  // The shoulder is inside the box of the body, the arm cuts into it, the other one only touches its side, and the buckle is about in its middle.
  const robot: Slabs = { Legs: [-0.3, 0.3, 0, 1], Body: [-0.6, 0.6, 1, 2.6], Head: [-0.4, 0.4, 2.6, 3.2], Shoulder: [0.4, 0.55, 2, 2.2], Arm: [0.5, 0.8, 1.4, 2.05], Other: [-0.9, -0.6, 0.9, 2.5], Buckle: [-0.1, 0.1, 1.71, 1.9] };
  // The step reaches a little deeper into the ground than the wall, and nothing holds the drone.
  const yard: Slabs = { Ground: [-2, 5, -0.3, 0.1], Wall: [1, 3, 0.05, 2.5], Step: [2.5, 3.5, 0, 0.3], Drone: [-1, 0, 1, 2], Light: [-0.6, -0.4, 1.1, 1.3] };
  const cases: [Slabs, string | string[], number, Record<string, number>][] = [
    [table, "Foot", 2, { Leg: 0.2, Top: 0.2, Vase: 0.2 }], [table, "Foot", 0.5, { Leg: -0.1 }], [table, "Other", 1.2, { Top: 0.2, Vase: 0.2 }],
    [shelves, "Shelf", 2, { Book: 0.1 }], [shelves, "Shelf", 0.5, { Book: -0.05 }], [shelves, "Left", 1.2, { Lid: 0.5 }], [shelves, "Cabinet", 1.2, {}],
    [street, "Sign", 1.5, { Sign: -0.4, Bell: -0.4 }], [street, "Sign", 0.5, { Sign: 0.4, Bell: 0.4 }], [street, "Bell", 2, { Bell: -0.2 }], [street, "Pole", 0.9, { Arm: -0.3, Sign: -0.3, Bell: -0.3 }],
    [room, "Chair", 1.5, { Cushion: 0.45 }], [hill, "Trunk", 1.5, { Crown: 0.8 }], [bed, "Mattress", 1.5, { Pillow: 0.1 }], [shelf, "Vase", 1.5, { Flowers: 0.1 }], [sofa, "Seat", 1.5, { Pillow: 0.075 }],
    [desk, ["Left", "Right"], 1.5, { Board: 0.36, Top: 0.36 }], [swing, ["Left", "Right"], 1.2, { Left: -0.38, Right: -0.38, Seat: -0.38 }], [swing, ["Left", "Right"], 0.8, { Left: 0.38, Right: 0.38, Seat: 0.38 }], [basket, "Flowers", 1.5, {}],
    [robot, "Body", 1.5, { Head: 0.8, Shoulder: 0.8, Arm: 0.8 }], [robot, "Arm", 1.2, { Arm: -0.13 }], [robot, "Other", 1.5, { Other: -0.8 }],
    [yard, "Step", 2, {}], [yard, "Light", 2, {}], [yard, "Ground", 1.5, { Wall: 0.2, Step: 0.2 }],
  ];
  for (const [slabs, scaled, height, by] of cases) {
    const parts = Object.entries(slabs).map(([name, [left, right, low, high]]) => ({ name, ...box(1), node: { scale: [right - left, high - low, 0.3], translation: [(left + right) / 2, (low + high) / 2, 0] } }));
    const { before, after } = edit(file(parts), { add: [scaled].flat().map(part => ({ op: "scale", part, height })) });
    for (const name in slabs) near(boxOf(after, name).min[1] - boxOf(before, name).min[1], by[name] ?? 0, 1e-5, `${name}, with the ${scaled} times ${height}`);
  }
});

test("in the file of a whole room, a taller chair leaves the lamp on the next table alone", () => {
  const slab = (name: string, x: number, y: number, w: number, h: number) => ({ name, ...box(1), node: { scale: [w, h, w], translation: [x, y, 0] } });
  const { before, after } = edit(file([slab("Floor", 0, -0.05, 20, 0.1), slab("Chair", 0, 0.45, 0.5, 0.9), slab("Cushion", 0, 0.95, 0.4, 0.1), slab("Table", 1, 0.4, 1, 0.8), slab("Lamp", 0.8, 1, 0.2, 0.4)]), { add: [{ op: "scale", part: "Chair", height: 1.5 }] });
  assert.deepEqual(after.parts.filter((p, i) => p !== before.parts[i]).map(p => p.name), ["Chair", "Cushion"]);
});

test("a mirrored part grows to the same side as its twin, and stays its mirror image", () => {
  const { after } = edit(file([{ name: "Left", ...box(6) }, { name: "Right", ...box(6), node: { scale: [-1, 1, 1], translation: [3, 0, 0] } }]), { add: [{ op: "scale", height: 2, width: 1.5 }] }), [left, right] = after.parts.map(placesOf);
  for (const [i, v] of left.entries()) near(right[i], i % 3 === 0 ? 3 - v : v, 1e-5, "a place");
  near(Math.max(...left.filter((_, i) => i % 3 === 1)), 1.5, 1e-6, "the top");
});

/** Two boxes on two bones, which stand in the scene or in nodes of their own. `skins`: 2 when the first has only one of them. */
const animated = (nodes: number, skins = 1) => file([{ name: "Body", ...box(2, 1, [0, 0.5, 0]), node: { skin: 0 } }, { name: "Head", ...box(2, 1, [0, 1.5, 0]), node: { skin: skins - 1 } }], w => {
  const list = w.json.nodes!, bones = [0, 1].map(i => list.push({ name: "bone" + i }) - 1), roots = Array.from({ length: nodes }, (_, i) => list.push({ name: "rig" + i, children: nodes === 1 ? bones : [bones[i]] }) - 1);
  w.json.skins = skins === 1 ? [{ joints: bones }] : [{ joints: [bones[0]] }, { joints: [bones[1], bones[0]] }];
  w.json.scenes![0].nodes!.push(...roots.length ? roots : bones);
});

test("a skeleton grows along once, wherever its top bones stand and however many skins share them", () => {
  for (const nodes of [0, 1, 2]) for (const skins of [1, 2]) {
    let bytes = animated(nodes, skins);
    // The second edit is one of the first one's export.
    for (const more of [{ height: 2 }, { width: 1.5 }]) {
      const { before, after, warnings } = edit(bytes, { add: [{ op: "scale", ...more }] }), saved = loadModel(bytes = saveModel(bytes, before, after));
      assert.equal(warnings, "");
      for (const part of ["Body", "Head"]) assert.deepEqual(boxOf(saved, part), boxOf(after, part), `${part}, ${nodes} nodes, ${skins} skins`);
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

test("only the vertices a part uses count", () => {
  const [left, right] = [box(2), box(2, 1, [5, 0, 0])], count = left.position.length / 3;
  const shared = file([{ name: "Left", position: [...left.position, ...right.position], index: left.index }, { name: "Right", ...right }], w => {
    const [a, b] = w.json.meshes!.map(m => m.primitives[0]);
    b.attributes = a.attributes;
    b.indices = w.add(Uint32Array.from(right.index.map(i => i + count)), "SCALAR", { target: 34963 });
  });
  const { before, after } = edit(shared, { add: [{ op: "scale", part: "Left", size: 2 }, { op: "recolor", part: "Left", color: "#ff0000" }] }), b = boxOf(after, "Left");
  near(b.min[0], -1, 1e-6, "left"); near(b.max[0], 1, 1e-6, "right"); near(b.max[1], 1.5, 1e-6, "top");
  assert.equal(after.parts[1], before.parts[1]);
  assert.equal(edit(shared, { add: [{ op: "recolor", part: "Right", color: "#ff0000" }] }).after.parts[1].color, undefined, "one colour needs no list");
  const color = Float32Array.from({ length: count * 8 }, (_, i) => i < count * 4 ? 0 : 1);
  assert.equal(partFacts({ ...before, parts: [{ ...before.parts[1], color }] }).parts[0].color, "#ffffff", "white next to a black one");
  // Vertices that no face uses, a hundred metres away.
  const stray = edit(file([{ name: "Box", position: [...box(4).position, 0, 100, 0, 100, 100, 0], index: box(4).index }]), { add: [{ op: "scale", height: 2 }] });
  const { min, max } = boxOf(stray.after); near(min[1], -0.5, 1e-6, "its lower end"); near(max[1], 1.5, 1e-6, "its upper end");
});

test("a door knob in a wide landscape is scaled exactly", () => {
  const knob = box(12, 0.06);
  for (const width of [50, 4000]) {
    const { after } = edit(file([{ name: "Ground", ...box(1, width, [0, -width / 2, 0]) }, { name: "Knob", ...knob, node: { translation: [width * 0.4, 1, 0] } }, { name: "Plate", ...box(12, 0.06, [0.06, 0, 0]), node: { translation: [width * 0.4, 1, 0] } }]), { add: [{ op: "scale", part: "Knob", height: 1.5 }] });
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
  const source = loadModel(writeGLB(glb)), list = (steps: Plan["add"], from = source) => evaluate(from, applyPlan([], { add: steps }, partsOf(from))).model.parts[0];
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
  assert.ok(edited([{ op: "shade", lightness: -0.4 }]).parts.every(p => !p.paint), "a darker picture keeps its hue");
  // Half blue: half of the paint, and the other half of the colour goes on tinting the picture.
  for (const { paint, look } of edited([{ op: "recolor", color: "#0000ff", amount: 0.5 }]).parts) for (const [i, v] of paint!.entries()) near(v * look.color[i % 3], i % 3 === 2 ? 0.5 : 0, 1e-6, "half");
  // Blue over a half red one: a quarter of the picture's own hue is left.
  for (const { paint, look } of edited([{ op: "recolor", color: "#ff0000", amount: 0.5 }, { op: "recolor", color: "#0000ff", amount: 0.5 }]).parts) for (const [i, v] of paint!.entries()) near(v * look.color[i % 3], [0.25, 0, 0.5][i % 3], 1e-6, "a half of the half");
});

test("a step for one part finds it by its name when the file has another order", () => {
  const w = new GlbWriter(readGLB(bytesOf("crate"))), before = loadModel(bytesOf("crate")), { json } = w, last = json.nodes!.length - 1;
  json.nodes!.reverse();
  for (const n of json.nodes!) if (n.children) n.children = n.children.map(c => last - c);
  for (const s of json.scenes!) s.nodes = s.nodes!.map(n => last - n);
  const turned = loadModel(w.finish()), steps = applyPlan([], { add: [{ op: "scale", part: "Lid", size: 1.5 }] }, partsOf(before));
  assert.notDeepEqual(turned.parts.map(p => [p.id, p.name]), before.parts.map(p => [p.id, p.name]));
  for (const m of [before, turned]) assert.deepEqual(evaluate(m, steps).model.parts.filter((p, i) => p !== m.parts[i]).map(p => p.name), ["Lid"]);
});

test("a lamp keeps its brightness with a new colour, and its colour with a new brightness", () => {
  const glow = (...add: object[]) => { const { look } = run("lantern", { add: add.map(s => ({ op: "glow", part: "Lamp", ...s })) } as Plan).after.parts.find(p => p.name === "Lamp")!; return [look.glow, look.emissive.map(v => +v.toFixed(3))]; };
  assert.deepEqual(glow({ strength: 8 }, { color: "#00ff00" }), [8, [0, 1, 0]]);
  assert.deepEqual(glow({ color: "#00ff00" }, { strength: 3 }), [3, [0, 1, 0]]);
  assert.equal(glow({ strength: 0 }, { color: "#00ff00" })[0], 2, "a lamp that was off");
});

test("a new size of the whole leaves four wheels one mesh, and a node that moves nothing is none", () => {
  const car = readGLB(file([{ name: "Body", ...box(1), node: { translation: [0, 1, 0] } }, { name: "Wheel", ...box(1), node: { translation: [1, 0, 0] } }]));
  for (const x of [2, 3]) car.json.scenes![0].nodes!.push(car.json.nodes!.push({ name: "Wheel" + x, mesh: 1, translation: [x, 0, 0] }) - 1);
  const bytes = writeGLB(car), saved = (add: object[]) => { const { before, after } = edit(bytes, { add } as Plan); return readGLB(saveModel(bytes, before, after)).json; };
  assert.deepEqual(saved([{ op: "scale", size: 2 }]).meshes, car.json.meshes);
  assert.equal(saved([{ op: "scale", size: 2 }, { op: "recolor", part: "Wheel2", color: "#d02020" }]).meshes!.length, 3);
  // Games take the meshes of such a file without their nodes, so the vertices have to have the size.
  for (const node of [{}, { translation: [0, 0, 0] }, { matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }]) {
    const tree = file([{ name: "Trunk", ...box(1) }, { name: "Crown", ...box(1, 1, [0, 1, 0]), node }]), { before, after } = edit(tree, { add: [{ op: "scale", size: 2 }] });
    assert.equal(readGLB(saveModel(tree, before, after)).json.nodes!.length, 2);
  }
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
    { op: "recolor", amount: 0 }, { op: "scale" }, { op: "scale", size: 2, height: 0.5, width: 0.5 }, { op: "shade" },
  ]) {
    const { model } = evaluate(m, applyPlan([], { add: [step] }, ["Rock"]));
    assert.ok(model.parts[0] === m.parts[0], step.op);
  }
});

test("null says nothing: a new step has the usual value there, and a change leaves what is there", () => {
  const [tall] = applyPlan([], { add: [{ op: "scale", part: "Lid", size: null, height: 3 }] }, ["Box", "Lid"]);
  assert.deepEqual([tall.part, tall.values], ["Lid", { size: 1, height: 3, width: 1 }]);
  const [now] = applyPlan([tall], { change: [{ step: "scale1", op: null, part: null, height: null, width: 2 }] }, ["Box", "Lid"]);
  assert.deepEqual(now, { ...tall, values: { size: 1, height: 3, width: 2 } });
});

test("an animated object that was scaled has its new size in the file, and its skeleton goes along", () => {
  const { bytes, saved, after } = run("sprout", { add: [{ op: "scale", size: 2 }] }), size = (m: Model) => { const { min, max } = boxOf(m); return max.map((v, i) => v - min[i]); };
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
  // A step for a part of it between two of the whole is in the vertices, and only that one.
  const mixed = run("sprout", { add: [{ op: "scale", height: 2 }, { op: "scale", part: "Sprout", width: 1.5 }, { op: "scale", size: 0.5 }] }), [a, b, c] = [was, mixed.after, loadModel(mixed.saved)].map(m => size(m));
  for (const [k, by] of [0.75, 1, 0.75].entries()) { near(b[k], a[k] * by, 1e-5, "the model"); near(c[k], a[k] * by, 1e-5, "its file"); }
  // A morph target keeps its own data as well.
  const w = new GlbWriter(readGLB(bytes)), moves = new Float32Array(was.parts[0].position.length).fill(0.5);
  w.json.meshes![0].primitives[0].targets = [{ POSITION: w.add(moves, "VEC3", { target: 34962 }) }];
  const face = w.finish(), big = edit(face, { add: [{ op: "scale", height: 2 }] }), [target] = loadModel(saveModel(face, big.before, big.after)).parts[0].targets;
  assert.ok(target.POSITION!.every(v => v === 0.5));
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
      const { before, after } = edit(bytes, { add: [{ op: "scale", ...more }] }, up), [was, now] = [after, loadModel(bytes = saveModel(bytes, before, after))].map(m => boxOf(m));
      for (const { matrix: m } of readGLB(bytes).json.nodes!.slice(nodes.length)) for (const [a, b] of [[0, 4], [4, 8], [8, 0]]) near(m![a] * m![b] + m![a + 1] * m![b + 1] + m![a + 2] * m![b + 2], 0, 1e-5, "the angle of its axes");
      for (const k of [0, 1, 2]) { near(now.min[k], was.min[k], 1e-5, "its lower end"); near(now.max[k], was.max[k], 1e-5, "its upper end"); }
    }
  }
});

test("a leaf with a front and a back that are lit alike stays so", () => {
  // All normals point up, as trees have them so that the crown is lit as one. The two faces at each corner cancel out.
  const side = [0, 0, 0, 0.3, 0.1, 0.1, 0.1, 1, 0.6, -0.2, 0.9, 0.5], position = [...side, ...side];
  const bytes = file([{ name: "Leaf", position, index: [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6] }], w => { w.json.meshes![0].primitives[0].attributes.NORMAL = w.add(Float32Array.from(position, (_, i) => Number(i % 3 === 1)), "VEC3", { target: 34962 }); });
  for (const step of [{ size: 2 }, { height: 3 }, { width: 0.4 }]) assert.deepEqual([...edit(bytes, { add: [{ op: "scale", ...step }] }).after.parts[0].normal!], position.map((_, i) => Number(i % 3 === 1)));
});

test("numbers that a file keeps small are read as what they mean, and a new size does not round them", () => {
  // Places in 16 bits over a node that makes them as large as they were, and places on the picture in 16 bits, which no edit touches.
  const w = new GlbWriter(readGLB(bytesOf("rock"))), [{ position, node, mesh }] = loadModel(bytesOf("rock")).parts, { attributes } = w.json.meshes![mesh].primitives[0], small = (a: Float32Array, to: (v: number) => number, type: string) => { const i = w.add(a.length ? Int16Array.from(a, v => Math.round(to(v) * 32767)) : a, type, { target: 34962 }); w.json.accessors![i].normalized = true; return i; };
  attributes.POSITION = small(position, v => v / 4, "VEC3"); attributes.TEXCOORD_0 = small(new Float32Array(position.length / 3 * 2).fill(0.5), v => v, "VEC2");
  w.json.nodes![node].scale = [4, 4, 4];
  const bytes = w.finish(), { before, after } = edit(bytes, { add: [{ op: "scale", height: 2 }] }), saved = saveModel(bytes, before, after), [a, b] = [before, loadModel(saved)].map(m => placesOf(m.parts[0])), low = boxOf(before).min[1];
  for (const [i, v] of a.entries()) near(b[i], i % 3 === 1 ? low + (v - low) * 2 : v, 1e-6, "a place");
  assert.equal(readGLB(saved).json.meshes![mesh].primitives[0].attributes.TEXCOORD_0, attributes.TEXCOORD_0);
});
