// Files as other programs really write them: in another order, with other names, and with things left out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GlbWriter, readFloats, readGLB, type GltfMaterial } from "../asset/glb.ts";
import { between, Body, cameFrom, invert, linearToHex, loadModel, multiply, nearest, saveModel, through, unstretched, type Model, type Part } from "../asset/model.ts";
import { addParts } from "../asset/parts.ts";
import { applyPlan, evaluate, withParts, type Plan, type Step } from "../asset/plan.ts";
import { takeParts } from "../asset/take.ts";
import { bytesOf, checks, dressed, elsewhere, partsOf, roofed } from "./samples.ts";

const crate = bytesOf("crate"), rock = bytesOf("rock"), sprout = bytesOf("sprout"), part = (m: Model, name: string) => m.parts.find(p => p.name === name)!;
let names = 0;
/** What a file makes of an asset, after some steps or none. */
function taken(bytes: Uint8Array, back: Uint8Array | ((out: Uint8Array) => Uint8Array), { only, add }: { only?: string; add?: Plan["add"] } = {}) {
  const source = loadModel(bytes), before = add ? applyPlan([], { add }, partsOf(source)) : [], now = evaluate(source, before).model, name = "take" + names++;
  const found = takeParts({ bytes, model: source }, now, typeof back === "function" ? back(saveModel(bytes, source, now)) : back, only);
  addParts(name, found.file);
  const steps = found.changed.length ? withParts(before, name, {}) : before, set = (values: object, model = source) => evaluate(model, steps.map((s, i) => i ? s : { ...s, values: { ...s.values, ...values } } as Step)).model;
  return { source, now, found, steps, set, model: evaluate(source, steps).model };
}
/** The same surface with its vertices, triangles and first corners in another order, and two vertices that nothing uses. */
function shuffled(p: Part): Partial<Part> {
  const count = p.position.length / 3, at = Array.from({ length: count + 2 }, (_, i) => (i * 7 + 3) % (count + 2)), own = (a: Float32Array, size: number) => { const out = new Float32Array((count + 2) * size); for (let i = 0; i < count; i++) out.set(a.subarray(i * size, i * size + size), at[i] * size); return out; };
  const faces = Array.from({ length: p.index.length / 3 }, (_, t) => [0, 1, 2].map(c => at[p.index[t * 3 + (c + t) % 3]])).reverse();
  return { position: own(p.position, 3), normal: own(p.normal, 3), index: Uint32Array.from(faces.flat()), ...(p.color ? { color: own(p.color, 4) } : {}), rest: p.rest.map(r => ({ ...r, array: own(r.array, r.size) })), targets: p.targets.map(t => Object.fromEntries(Object.entries(t).map(([k, d]) => [k, own(d, 3)]))) };
}
/** The same file with other parts, for one with a skeleton. */
const rewritten = (bytes: Uint8Array, change: (p: Part) => Partial<Part>) => { const m = loadModel(bytes); return saveModel(bytes, m, { ...m, parts: m.parts.map(p => ({ ...p, ...change(p) })) }); };
const height = (p: Part) => { const { min, max } = new Body({ parts: [p], skipped: [] }).bounds(); return max[1] - min[1]; };
/** The normals at the first corners of a part, in its own space. */
const normals = (p: Part, corners: number) => Array.from(p.index.slice(0, corners), v => p.normal.slice(v * 3, v * 3 + 3));
const turned = (a: ArrayLike<number>[], b: ArrayLike<number>[]) => Math.max(...a.map((n, i) => Math.hypot(n[0] - b[i][0], n[1] - b[i][1], n[2] - b[i][2])));

test("the same surface is no change, however it is written", () => {
  for (const name of ["rock", "lantern", "crate", "mushroom"]) for (const by of [undefined, [0, 0, -100, 0, 0, 100, 0, 0, 100, 0, 0, 0, 5, 1, -3, 1]])
    assert.deepEqual(taken(bytesOf(name), out => elsewhere(out, shuffled, by), { add: [{ op: "taper", top: 0.6 }, { op: "cover", with: "snow", where: "top" }] }).found.changed, [], name);
  // An animated object, also one that has been scaled, whose normals an export leaves as they were.
  for (const add of [undefined, [{ op: "scale", size: 2 }], [{ op: "scale", height: 1.5 }], [{ op: "taper", top: 0.5 }]]) assert.deepEqual(taken(sprout, out => rewritten(out, shuffled), { add }).found.changed, [], JSON.stringify(add));
  // A door knob in a landscape, with its place in the numbers.
  const w = new GlbWriter(readGLB(elsewhere(rock, p => ({ position: p.position.map(v => v * 0.03) }))));
  w.json.nodes![0] = { ...w.json.nodes![0], matrix: undefined, translation: [8.123, 1.05, 30.3] };
  const knob = w.finish();
  assert.deepEqual(taken(knob, elsewhere(knob, undefined, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).found.changed, []);
  // The vertices of all parts in one list.
  const lists = new GlbWriter(readGLB(elsewhere(crate))), [a, b] = lists.json.meshes!.map(m => m.primitives[0]), pair = [0, 1].map(i => loadModel(elsewhere(crate)).parts[i]), one = pair[0].toAsset, both = (of: (p: Part) => Float32Array) => Float32Array.from(pair.flatMap(p => [...of({ ...p, ...through(p, multiply(invert(one), p.toAsset)) })]));
  a.attributes = b.attributes = { POSITION: lists.add(both(p => p.position), "VEC3", { target: 34962, bounds: true }), NORMAL: lists.add(both(p => p.normal), "VEC3", { target: 34962 }), TEXCOORD_0: lists.add(both(p => p.rest[0].array), "VEC2", { target: 34962 }) };
  b.indices = lists.add(Uint16Array.from(pair[1].index, v => v + pair[0].position.length / 3), "SCALAR", { target: 34963 });
  lists.json.nodes![1].matrix = one;
  assert.deepEqual(taken(crate, lists.finish()).found.changed, []);
});

test("a skeleton that stands in another pose in the file moves nothing", () => {
  // The asset was saved in the middle of a movement. The other program puts its bones back to where they were tied.
  const pose = (bytes: Uint8Array) => { const w = new GlbWriter(readGLB(bytes)), n = w.json.nodes![w.json.skins![0].joints[0]]; Object.assign(n, { rotation: [0, 0, Math.sin(0.26), Math.cos(0.26)], translation: [0.5, 0.1, 0] }); return w.finish(); };
  assert.deepEqual(taken(pose(sprout), sprout).found.changed, []);
  const { model, source } = taken(pose(sprout), rewritten(sprout, p => roofed(p, 0.1))), [p] = source.parts, [q] = model.parts;
  assert.ok(p.index.every((v, i) => [0, 1, 2].every(k => Math.abs(p.position[v * 3 + k] - q.position[q.index[i] * 3 + k]) < 1e-6)), "in the space that the bones start from");
});

/** Some boxes of the crate with these names, materials and places. */
function boxes(...list: { name?: string; material?: string; at?: number; high?: number; node?: number }[]): Uint8Array {
  const w = new GlbWriter(readGLB(elsewhere(crate, p => p.name === "Box" ? undefined : null))), { json } = w, [mesh] = json.meshes!, [{ material: _, ...one }] = mesh.primitives, own = readFloats(readGLB(elsewhere(crate, p => p.name === "Box" ? undefined : null)), one.attributes.POSITION).array;
  Object.assign(json, { nodes: [], meshes: [], materials: [], scenes: [{ nodes: [] }] });
  for (const { name, material = "Wood", at = 0, high = 1, node } of list) {
    let m = json.materials!.findIndex(m => m.name === material);
    if (m < 0) m = json.materials!.push({ name: material }) - 1;
    const primitive = { ...one, material: m, attributes: { ...one.attributes, POSITION: w.add(own.map((v, i) => i % 3 === 0 ? v + at : i % 3 === 1 ? v * high : v), "VEC3", { target: 34962, bounds: true }) } };
    if (node !== undefined) json.meshes![node].primitives.push(primitive);
    else json.scenes![0].nodes!.push(json.nodes!.push({ ...(name ? { name } : {}), mesh: json.meshes!.push({ primitives: [primitive] }) - 1 }) - 1);
  }
  return w.finish();
}
/** How high each part of the asset comes out, in boxes. */
const highs = ({ model, source }: { model: Model; source: Model }) => model.parts.map((p, i) => Math.round(height(p) / height(source.parts[i]) * 10) / 10);

test("parts that programs have numbered anew are told apart by their places", () => {
  const cubes = boxes({ name: "Cube" }, { name: "Cube.001", material: "Iron", at: 5 });
  // There was a Cube already, so each has the number of the next.
  assert.deepEqual(highs(taken(cubes, boxes({ name: "Cube.001" }, { name: "Cube.002", material: "Iron", at: 5, high: 3 }))), [1, 3]);
  const alike = boxes({ name: "Cube" }, { name: "Cube.001", at: 5 }), swapped = boxes({ name: "Cube.002", at: 5, high: 3 }, { name: "Cube.001" });
  assert.deepEqual([highs(taken(alike, swapped)), highs(taken(alike, swapped, { only: "Cube.001" })), taken(alike, swapped, { only: "Cube" }).found.changed], [[1, 3], [1, 3], []]);
  // Two of the same name, and a file that has them the other way round.
  assert.deepEqual(highs(taken(boxes({ name: "Wheel" }, { name: "Wheel", at: 5 }), boxes({ name: "Wheel", at: 5, high: 2 }, { name: "Wheel" }))), [1, 2]);
  // Where the names are to be relied on, a part can have moved.
  assert.deepEqual(highs(taken(alike, boxes({ name: "Cube", at: 4, high: 2 }, { name: "Cube.001", at: 9 }))), [2, 1]);
  // Numbers of the asset's own, with another one on top, and names as three.js writes them.
  const planks = boxes({ name: "Plank 1" }, { name: "Plank 2", at: 5 }, { name: "Leg.001", at: 10 }), as = (...n: string[]) => boxes({ name: n[0] }, { name: n[1], at: 5, high: 2 }, { name: n[2], at: 10 });
  for (const n of [["Plank 1.001", "Plank 2.001", "Leg.001.001"], ["Plank_1", "Plank_2", "Leg001"], ["plank 1", "plank 2", "leg.004"]]) assert.deepEqual(highs(taken(planks, as(...n))), [1, 2, 1], n.join());
  // Without any names, those in the same place are the same.
  assert.deepEqual(highs(taken(cubes, boxes({ at: 5, material: "Iron", high: 2 }, {}))), [1, 2]);
});

test("a name and a place say more than a material, and numbers keep their order", () => {
  const two = boxes({ name: "Cube", material: "Gold" }, { name: "Cube.001", material: "Iron", at: 5, high: 2 });
  // Brought into a scene that has such materials already, and with the names alone the same as before.
  assert.deepEqual(taken(two, boxes({ name: "Cube", material: "Iron" }, { name: "Cube.001", material: "Zinc", at: 5, high: 2 })).found.changed, []);
  assert.deepEqual(taken(two, boxes({ name: "Cube.001", material: "Iron" }, { name: "Cube.002", material: "Zinc", at: 5, high: 2 })).found.changed, []);
  // All of them have other numbers and stand higher, so neither a name nor a place is the same.
  const row = (names: string[], up: number) => { const w = new GlbWriter(readGLB(boxes(...names.map((name, i) => ({ name, at: i * 5, high: i + 1 }))))); for (const n of w.json.nodes!) n.translation = [0, up, 0]; return w.finish(); };
  for (const [mine, theirs] of [[["Cube", "Cube.001", "Cube.002"], ["Cube.001", "Cube.002", "Cube.003"]], [["Wheel", "Wheel", "Wheel"], ["Wheel", "Wheel_1", "Wheel_2"]]]) {
    const { model, source, found } = taken(row(mine, 0), row(theirs, 0.1));
    assert.equal(found.changed.length, 3);
    for (const [i, p] of model.parts.entries()) assert.ok(p.position.every((v, k) => Math.abs(v - source.parts[i].position[k] - (k % 3 === 1 ? 0.1 : 0)) < 1e-5), `${mine[i]} is itself`);
  }
  // Two crossed planks are in one box.
  const cross = (...names: string[]) => { const w = new GlbWriter(readGLB(boxes(...names.map(name => ({ name }))))); for (const [i, n] of w.json.nodes!.entries()) n.matrix = [1, i ? -2 : 2, 0, 0, i ? 0.1 : -0.1, 0.05, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1]; return w.finish(); };
  assert.deepEqual(taken(cross("Plank", "Plank.001"), cross("Plank.001", "Plank.002")).found.changed, []);
  // An asset without names gets some from every program.
  assert.deepEqual(highs(taken(boxes({}, { material: "Iron", at: 5 }), boxes({ name: "mesh_0" }, { name: "mesh_1", material: "Iron", at: 5, high: 2 }))), [1, 2]);
});

test("a copy kept beside the changed part, and pieces that were joined, are pointed out", () => {
  const two = boxes({ name: "Box" }, { name: "Lid", material: "Iron", at: 5 }), kept = boxes({ name: "Box", high: 2 }, { name: "Box.001" }, { name: "Lid", material: "Iron", at: 5 });
  assert.throws(() => taken(two, kept), /The file has Box twice: Box.001 stands where it was/);
  assert.throws(() => taken(two, kept, { only: "Box" }), /Box.001 stands in the file where Box was, and nothing has changed on it.*delete Box.001/);
  // By its exact name, also when it stands where another one was.
  const row = boxes({ name: "Cube" }, { name: "Cube.001", at: 5 }), { found, model } = taken(row, boxes({ name: "Cube", at: 5 }), { only: "Cube" });
  assert.deepEqual([found.changed, Math.round(model.parts[0].position[0] - loadModel(row).parts[0].position[0])], [["Cube"], 5]);
  const body = (second: string) => boxes({ name: "Body" }, { material: second, at: 5, node: 0 }, { name: "Foot", at: 9 }), one = boxes({ name: "Body" }, { name: "Foot", at: 9, high: 2 });
  assert.throws(() => taken(body("Iron"), one), /Body has one material in the file and 2 in the asset. Give it the same 2/);
  assert.throws(() => taken(body("Wood"), one), /Body is made of 2 pieces in the asset, some of one material, and of 1 in the file/);
  assert.deepEqual(taken(body("Wood"), one, { only: "Foot" }).found.changed, ["Foot"]);
});

test("where the file's animation has a part is no change of it", () => {
  // A door on a hinge that starts open. Programs write the nodes as they stand when the animation starts.
  const door = (turned: boolean) => {
    const w = new GlbWriter(readGLB(boxes({ name: "Frame" }, { name: "Door", material: "Iron", at: 1 }))), { json } = w, s = Math.SQRT1_2;
    const hinge = json.nodes!.push({ name: "Hinge", translation: [3, 0, 0], children: [1], ...(turned ? { rotation: [0, s, 0, s] } : {}) }) - 1;
    json.scenes![0].nodes = [0, hinge];
    (json as { animations?: unknown }).animations = [{ samplers: [{ input: w.add(Float32Array.of(0, 1), "SCALAR", { bounds: true }), output: w.add(Float32Array.of(0, s, 0, s, 0, 0, 0, 1), "VEC4") }], channels: [{ sampler: 0, target: { node: hinge, path: "rotation" } }] }];
    return w.finish();
  };
  assert.deepEqual(taken(door(false), door(true)).found.changed, []);
});

test("a part that nobody can place is refused, and the refusal says what to do", () => {
  const two = boxes({ name: "Box" }, { name: "Lid", material: "Iron", at: 5 }), refused = (file: Uint8Array, why: RegExp, only?: string) => assert.throws(() => taken(two, file, { only }), why);
  const split = boxes({ name: "Box" }, { name: "Lid", material: "Iron", at: 5 }, { material: "Gold", at: 5.2, node: 1 });
  refused(split, /^Error: Lid has 2 materials in the file and 1 in the asset. Give it one material/);
  refused(split, /Lid has 2 materials/, "Lid");
  assert.deepEqual(taken(two, split, { only: "Box" }).found.changed, [], "the lid does not matter then");
  // One that is new does not take the place of one that is gone, unless somebody says so.
  const handle = boxes({ name: "Box" }, { name: "Handle", material: "Gold", at: 5, high: 2 });
  refused(handle, /a part that the asset does not have: Handle.*\(Lid\), or name that one with --part/s);
  const { found, ...rest } = taken(two, handle, { only: "Lid" });
  assert.deepEqual([highs(rest), found.warnings], [[1, 2], ["Handle was taken for Lid."]]);
  refused(boxes({ name: "Box" }), /The file has no part Lid. It has Box/, "Lid");
  refused(boxes({ name: "Box" }, { name: "Lid" }, { name: "Knob" }, { name: "Foot" }), /parts that the asset does not have: Knob, Foot.*Join it to one of Box, Lid/s);
  assert.deepEqual(taken(two, boxes({ name: "Box" })).found.kept, ["Lid"]);
  // With one part on each side there is no doubt, but it is said.
  assert.deepEqual(taken(rock, elsewhere(rock, p => ({ ...roofed(p), name: "Stone" }))).found.warnings, ["Stone was taken for Rock."]);
});

test("what the asset itself has and nobody can edit does not get in the way", () => {
  const rope = (bytes: Uint8Array) => { const w = new GlbWriter(readGLB(bytes)); w.json.scenes![0].nodes!.push(w.json.nodes!.push({ name: "Rope", mesh: w.json.meshes!.push({ primitives: [{ mode: 1, attributes: { POSITION: w.add(Float32Array.of(0, 0, 0, 0, 2, 0), "VEC3", { bounds: true }) } }] }) - 1 }) - 1); return w.finish(); };
  assert.deepEqual([taken(rope(crate), out => out, { add: [{ op: "taper" }] }).found.changed, taken(rope(crate), rope(elsewhere(crate, p => p.name === "Lid" ? roofed(p) : undefined))).found], [[], { ...taken(crate, elsewhere(crate, p => p.name === "Lid" ? roofed(p) : undefined)).found }]);
  assert.deepEqual(taken(crate, rope(crate)).found.warnings, ["Left out, as it can't be read: Rope is not made of triangles."]);
});

test("a change of anything that a surface has is a change", () => {
  const w = new GlbWriter(readGLB(rock)), [p] = loadModel(rock).parts;
  w.json.meshes![0].primitives[0].targets = [{ POSITION: w.add(p.position.map(v => v * 0.1), "VEC3", { target: 34962, bounds: true }), NORMAL: w.add(new Float32Array(p.position.length), "VEC3", { target: 34962 }) }];
  const keyed = w.finish(), key = taken(keyed, elsewhere(keyed, q => ({ targets: [{ POSITION: q.targets[0].POSITION.map(v => v * 5) }] })));
  assert.deepEqual([key.found.changed, Object.keys(key.model.parts[0].targets[0])], [["Rock"], ["POSITION", "NORMAL"]]);
  const list = (q: Part, name: string) => q.rest.find(r => r.name === name)!.array, swap = (a: Float32Array) => a.map((_, i) => a[i ^ 1]);
  assert.deepEqual(taken(sprout, rewritten(sprout, q => ({ rest: q.rest.map(r => /^WEIGHTS/.test(r.name) ? { ...r, array: swap(r.array) } : r) }))).found.changed, ["Sprout"]);
  // The two slots of a vertex the other way round are the same weights.
  assert.deepEqual(taken(sprout, rewritten(sprout, q => ({ rest: q.rest.map(r => /^(WEIGHTS|JOINTS)/.test(r.name) ? { ...r, array: swap(r.array) } : r) }))).found.changed, []);
  const uv = taken(rock, elsewhere(rock, q => ({ rest: q.rest.map(r => ({ ...r, array: r.array.map(v => v * 3) })) })));
  assert.deepEqual([uv.found.changed, list(uv.model.parts[0], "TEXCOORD_0")[5]], [["Rock"], Math.fround(list(p, "TEXCOORD_0")[5] * 3)]);
  const look = taken(crate, elsewhere(crate, q => q.name === "Lid" ? { look: { ...q.look, metalness: 0.7, emissive: [0, 0.5, 1], glow: 4 }, color: new Float32Array(q.position.length / 3 * 4).fill(0.5) } : { look: { ...q.look, alpha: 0.3 } })), lid = part(look.model, "Lid");
  assert.deepEqual([look.found.changed, lid.look.metalness, lid.look.emissive, lid.look.glow, lid.color![7]], [["Lid"], 0.7, [0, 0.5, 1], 4, 0.5]);
  assert.match(look.found.warnings.join(), /^Box lets another amount of light through/);
});

test("normals that are missing or point elsewhere are worked out", () => {
  // The way that each triangle faces, against its normals: 1 where they agree.
  const agree = (q: Part) => { const { position: v, normal: n, index } = q, out: number[] = []; for (let t = 0; t < index.length; t += 3) { const [a, b, c] = [0, 1, 2].map(k => index[t + k] * 3), u = [0, 1, 2].map(k => v[b + k] - v[a + k]), w = [0, 1, 2].map(k => v[c + k] - v[a + k]), f = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], l = Math.hypot(...f); out.push(Math.min(...[a, b, c].map(i => (f[0] * n[i] + f[1] * n[i + 1] + f[2] * n[i + 2]) / l))); } return Math.min(...out); };
  const bare = (bytes: Uint8Array) => { const w = new GlbWriter(readGLB(bytes)); for (const m of w.json.meshes!) for (const p of m.primitives) delete p.attributes.NORMAL; return w.finish(); };
  // A box whose corners are shared, without normals: its edges are hard.
  const box = elsewhere(crate, p => { const at = new Map<string, number>(), own: number[] = [], index = p.index.map(v => { const k = [...p.position.subarray(v * 3, v * 3 + 3)].join(); if (!at.has(k)) { at.set(k, own.length / 3); own.push(...p.position.subarray(v * 3, v * 3 + 3)); } return at.get(k)!; }); return { position: Float32Array.from(own, (v, i) => i % 3 === 1 ? v * 2 : v), normal: new Float32Array(own.length), index, rest: [] }; });
  const flat = taken(crate, bare(box));
  assert.deepEqual([flat.found.changed.sort(), flat.found.warnings], [["Box", "Lid"], []]);
  for (const p of flat.model.parts) assert.ok(agree(p) > 0.999, p.name);
  assert.deepEqual(taken(crate, bare(crate)).found.changed, [], "missing alone is no change");
  // What a program has pushed out, with sides that are lit like the top.
  const sides = taken(crate, elsewhere(crate, p => p.name === "Lid" ? { ...roofed(p, 3), normal: Float32Array.from({ length: p.position.length + 18 }, (_, i) => i < p.position.length ? p.normal[i] : i % 3 === 1 ? 1 : 0) } : undefined));
  assert.ok(agree(part(sides.model, "Lid")) > 0.99);
  assert.match(sides.found.warnings.join(), /^2 triangles of Lid had normals in the file that point somewhere else/);
  // One odd sliver in the asset itself is no reason to leave the others.
  const odd = elsewhere(rock, p => { const r = roofed(p, 0.01), n = p.normal.length; return { ...r, normal: r.normal!.map((v, i) => i < n ? v : -v) }; }), pushed = taken(odd, elsewhere(odd, p => { const r = roofed(p, 3), n = p.normal.length; return { ...r, normal: r.normal!.map((v, i) => i < n ? v : i % 3 === 1 ? 1 : 0) }; }));
  assert.match(pushed.found.warnings.join(), /triangles of Rock had normals/);
  assert.ok(agree(pushed.model.parts[0]) > 0);
});

test("shape keys and a scale on the other program's nodes leave the shading right", () => {
  const w = new GlbWriter(readGLB(rock)), [p] = loadModel(rock).parts, delta = p.normal.map((v, i) => i % 3 === 1 ? 0.2 : v * -0.1);
  w.json.meshes![0].primitives[0].targets = [{ POSITION: w.add(p.position.map((v, i) => i % 3 === 1 ? v * 0.2 : 0), "VEC3", { target: 34962, bounds: true }), NORMAL: w.add(delta, "VEC3", { target: 34962 }) }];
  const keyed = w.finish();
  for (const k of [1, 0.01, 100]) {
    const { model } = taken(keyed, elsewhere(keyed, q => ({ position: q.position.map((v, i) => i % 3 === 1 ? v + 0.01 : v) }), [k, 0, 0, 0, 0, k, 0, 0, 0, 0, k, 0, 0, 0, 0, 1])), t = model.parts[0].targets[0];
    for (let i = 0; i < 300; i++) assert.ok(Math.abs(t.NORMAL[i] - delta[i]) < 1e-3, `x${k}: ${t.NORMAL[i]}, not ${delta[i]}`);
  }
});

test("a scale before the step stays a slider for the normals of an animated object too", () => {
  const { source, set, now, model } = taken(sprout, out => rewritten(out, p => roofed(p, 0.1)), { add: [{ op: "scale", height: 2.5, width: 0.7 }] }), [p] = source.parts, n = p.index.length, own = (m: Model) => unstretched(m.parts[0], p);
  assert.ok(turned(normals(own(model), n), normals(own(now), n)) < 1e-3);
  assert.ok(turned(normals(set({ height: 1, width: 1 }).parts[0], n), normals(p, n)) < 1e-3);
});

test("places on the picture keep their numbers, whatever format the asset has them in", () => {
  const [p] = loadModel(rock).parts, uv = p.rest[0].array, list = (m: Model) => m.parts[0].rest[0], w = new GlbWriter(readGLB(rock));
  w.json.meshes![0].primitives[0].attributes.TEXCOORD_0 = w.add(Uint16Array.from(uv, v => Math.round((v - Math.floor(v)) * 65535)), "VEC2", { target: 34962, normalized: true });
  const small = w.finish(), wide = (k: number) => elsewhere(small, q => ({ rest: q.rest.map(r => ({ name: r.name, size: r.size, array: r.array.map(v => v * k) })) }));
  for (const [k, integer] of [[0.5, "u16"], [1.8, undefined]] as const) {
    const { model, source } = taken(small, wide(k)), saved = loadModel(saveModel(small, source, model));
    for (const m of [model, saved]) { assert.equal(list(m).integer, integer); for (let i = 0; i < 50; i++) assert.ok(Math.abs(list(m).array[i] - list(source).array[i] * k) < 1e-4, `${k}: ${i}`); }
  }
  // A shift of the picture in the file's material belongs to the numbers. The asset's material goes on having its own.
  const picture = (bytes: Uint8Array, shift?: object) => { const w = new GlbWriter(readGLB(bytes)); w.json.materials = [{ name: "Rock paint", pbrMetallicRoughness: { baseColorTexture: { index: 0, ...(shift ? { extensions: { KHR_texture_transform: shift } } : {}) } } } as GltfMaterial]; w.json.meshes![0].primitives[0].material = 0; return w.finish(); };
  const spread = elsewhere(rock, q => ({ rest: q.rest.map(r => ({ ...r, array: r.array.map((v, i) => (v - (i & 1 ? 0.25 : 0.5)) * 4) })) }));
  assert.deepEqual(taken(picture(rock), picture(spread, { scale: [0.25, 0.25], offset: [0.5, 0.25] })).found.changed, []);
  assert.deepEqual(taken(picture(rock, { scale: [2, 2] }), picture(rock)).found.changed, [], "a program that does not know of it leaves it out");
});

test("the weights of the bones add up, and hang on the bones by their names", () => {
  const p = loadModel(sprout).parts[0], find = (rest: Part["rest"], name: string) => rest.find(r => r.name === name)!, sums = (q: Part) => { const w = q.rest.filter(r => /^WEIGHTS/.test(r.name)); return Array.from({ length: q.position.length / 3 }, (_, v) => w.reduce((n, r) => n + r.array[v * 4] + r.array[v * 4 + 1] + r.array[v * 4 + 2] + r.array[v * 4 + 3], 0)); };
  // A fifth bone, and weights that say less than all.
  const more = (q: Part, k: number, second: boolean) => { const w = find(q.rest, "WEIGHTS_0"), j = find(q.rest, "JOINTS_0"); return { ...roofed({ ...q, rest: [...q.rest.map(r => r === w ? { ...r, array: r.array.map(v => v * k) } : r), ...(second ? [{ ...j, name: "JOINTS_1" }, { ...w, name: "WEIGHTS_1", array: w.array.map(v => v * (1 - k)) }] : [])] }, 0.1) }; };
  const wider = (k: number, second: boolean) => { const w = new GlbWriter(readGLB(rewritten(sprout, q => roofed(q, 0.1)))), q = { ...p, ...more(p, k, second) }, a = w.json.meshes![w.json.nodes![p.node].mesh!].primitives[0].attributes; for (const r of q.rest) if (/^(JOINTS|WEIGHTS)/.test(r.name)) a[r.name] = w.add(/^J/.test(r.name) ? Uint8Array.from(r.array) : r.array, "VEC4", { target: 34962 }); return w.finish(); };
  for (const [asset, file] of [[sprout, wider(0.9, true)], [sprout, wider(0.8, false)], [wider(0.5, true), rewritten(sprout, q => roofed(q, 0.3))]]) for (const n of sums(taken(asset, file).model.parts[0])) assert.ok(Math.abs(n - 1) < 1e-4, String(n));
  // The asset is exported again with its bones the other way round. The step that was made before goes on working.
  const again = (gone = false) => {
    const g = readGLB(sprout), w = new GlbWriter(g), skin = w.json.skins![0], n = skin.joints.length, binds = readFloats(g, skin.inverseBindMatrices!).array;
    skin.inverseBindMatrices = w.add(Float32Array.from({ length: binds.length }, (_, i) => binds[(n - 1 - (i >> 4)) * 16 + i % 16]), "MAT4");
    skin.joints = skin.joints.toReversed();
    if (gone) for (const j of skin.joints) w.json.nodes![j].name += " left";
    w.json.meshes![w.json.nodes![p.node].mesh!].primitives[0].attributes.JOINTS_0 = w.add(Uint8Array.from(find(p.rest, "JOINTS_0").array, v => n - 1 - v), "VEC4", { target: 34962 });
    return loadModel(w.finish());
  };
  const { steps, model } = taken(sprout, rewritten(sprout, q => roofed(q, 0.1))), named = (m: Model, bones: Part["hangs"]) => { const [q] = m.parts, j = find(q.rest, "JOINTS_0").array, w = find(q.rest, "WEIGHTS_0").array; return Array.from({ length: j.length }, (_, i) => w[i] ? bones![j[i]].name + w[i].toFixed(3) : ""); };
  assert.deepEqual(named(evaluate(again(), steps).model, again().parts[0].hangs), named(model, p.hangs));
  const lost = evaluate(again(true), steps);
  assert.deepEqual([lost.model.parts[0].position.length, lost.warnings.map(w => w.message)], [p.position.length, ["Sprout hangs on bones that the asset does not have any more, so its shape was left out"]]);
});

test("colours that nobody has touched follow the steps that made them, and new ones stay as they are", () => {
  const add = [{ op: "recolor", color: "#1030e0", where: "top" }], bright = (p: Part) => { const out = new Map<string, number>(); for (let v = 0; v < p.position.length / 3; v++) { const hex = linearToHex([0, 1, 2].map(k => p.look.color[k] * (p.color?.[v * 4 + k] ?? 1))); out.set(hex, (out.get(hex) ?? 0) + 1); } return [...out].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([hex]) => hex).sort(); };
  // The roof has the colours of the places that it stands on.
  const copied = (p: Part) => { const r = roofed(p); return { ...r, color: between(p.position, p, cameFrom(p.position, p, r.position!, { ...p, ...r }))(p.color!, 4) }; };
  const lid = (m: Model) => bright(part(m, "Lid")), wood = lid(loadModel(crate)), shaped = taken(crate, out => elsewhere(out, p => p.name === "Lid" ? copied(p) : undefined), { add: [{ ...add[0], part: "Lid" }] });
  assert.deepEqual(lid(shaped.model), ["#1030e0", ...wood].sort());
  assert.deepEqual(lid(shaped.set({ color: "#e01010" })), ["#e01010", ...wood].sort());
  assert.deepEqual(lid(shaped.set({ amount: 0 })), wood);
  // A copy to which the game has given a colour of its own keeps it.
  const blue = { ...shaped.source, parts: shaped.source.parts.map(p => ({ ...p, look: { ...p.look, color: [0.05, 0.1, 0.6] as [number, number, number] } })) };
  assert.equal(lid(shaped.set({}, blue))[0], "#1030e0");
  assert.ok(!lid(shaped.set({}, blue)).includes(wood[0]));
  // Somebody has painted it red over there. Then it is what they saw, whatever becomes of the step before.
  const red = taken(crate, out => elsewhere(out, p => p.name === "Lid" ? { ...roofed(p), color: Float32Array.from({ length: roofed(p).color!.length }, (_, i) => i % 4 && i % 4 < 3 ? 0 : 1) } : undefined), { add: [{ ...add[0], part: "Lid" }] }), was = lid(red.model);
  assert.equal(was.length, 1);
  for (const values of [{ color: "#e01010" }, { amount: 0 }]) assert.deepEqual(lid(red.set(values)), was, JSON.stringify(values));
});

/** The colours of a part's vertices, as many times as each comes. */
const paints = (p: Part) => { const out: Record<string, number> = {}; for (let v = 0; v < p.position.length / 3; v++) { const hex = linearToHex([0, 1, 2].map(k => p.look.color[k] * (p.color?.[v * 4 + k] ?? 1))); out[hex] = (out[hex] ?? 0) + 1; } return out; };

test("paint on what is new counts, and paint that has moved along is no new one", () => {
  // Snow over brown wood has nearly every colour between the two. Yellow is none of them.
  const add = [{ op: "cover", with: "snow", part: "Lid", where: "top" }], yellow = [0.8, 0.7, 0.1];
  const lid = part(taken(crate, out => elsewhere(out, p => { if (p.name !== "Lid") return; const r = roofed(p), n = p.position.length / 3 * 4; return { ...r, color: r.color!.map((v, i) => i < n ? v : i % 4 < 3 ? yellow[i % 4] / p.look.color[i % 4] : 1) }; }), { add }).model, "Lid");
  assert.equal(paints(lid)[linearToHex(yellow)], 6, JSON.stringify(paints(lid)));
  // Moved or stretched as a whole, with its colours: the slider goes on working, and the paint has the edge it had.
  const top = [{ op: "recolor", color: "#1030e0", where: "top", part: "Lid" }];
  for (const move of [(v: number) => v + 0.2, (v: number) => v * 1.1]) {
    const { now, model, set } = taken(crate, out => elsewhere(out, p => p.name === "Lid" ? { position: p.position.map((v, i) => i % 3 === 1 ? move(v) : v) } : undefined), { add: top });
    assert.deepEqual(paints(part(model, "Lid")), paints(part(now, "Lid")));
    assert.equal(Object.keys(paints(part(set({ amount: 0 }), "Lid"))).length, 1);
  }
});

/** A part with every edge cut in the middle, where everything is between what the two ends have. */
function halved(p: Part): Partial<Part> {
  const n = p.position.length / 3, ends: number[][] = [], made = new Map<string, number>(), middle = (...e: number[]) => { const key = e.sort((x, y) => x - y).join(); if (!made.has(key)) made.set(key, n + ends.push(e) - 1); return made.get(key)!; };
  const index = Array.from({ length: p.index.length / 3 }, (_, t) => { const [a, b, c] = p.index.subarray(t * 3, t * 3 + 3), x = middle(a, b), y = middle(b, c), z = middle(c, a); return [a, x, z, x, b, y, z, y, c, x, y, z]; }).flat();
  const grow = (l: Float32Array, size: number) => Float32Array.from([...l, ...ends.flatMap(([a, b]) => Array.from({ length: size }, (_, k) => (l[a * size + k] + l[b * size + k]) / 2))]);
  return { index: Uint32Array.from(index), position: grow(p.position, 3), normal: grow(p.normal, 3), ...(p.color ? { color: grow(p.color, 4) } : {}), rest: p.rest.map(r => ({ ...r, array: grow(r.array, r.size) })) };
}

test("where faces were only cut, paint keeps its soft edge and its slider, and a copy the colour that the game gave it", () => {
  let file: Uint8Array;
  const { source, now, model, set } = taken(rock, out => file = elsewhere(out, halved), { add: [{ op: "recolor", color: "#e01010", where: "top" }] }), [p] = model.parts, theirs = part(loadModel(file!), "Rock");
  const off = p.position.map((_, i) => p.look.color[i % 3] * p.color![(i / 3 | 0) * 4 + i % 3] - theirs.look.color[i % 3] * theirs.color![(i / 3 | 0) * 4 + i % 3]);
  assert.ok(p.position.length > now.parts[0].position.length * 3 && off.every(v => Math.abs(v) < 0.02), `${Math.max(...off)}`);
  assert.deepEqual(Object.keys(paints(set({ amount: 0 }).parts[0])), [linearToHex(source.parts[0].look.color)]);
  const blue = { ...source, parts: [{ ...source.parts[0], look: { ...source.parts[0].look, color: [0.05, 0.1, 0.6] as [number, number, number] } }] };
  assert.ok(paints(set({}, blue).parts[0])[linearToHex([0.05, 0.1, 0.6])] > 1000);
});

/** A board of squares side by side. Each has its own four vertices, so that two stand on every line between them. */
function board(squares: number, more: (p: { places: number[]; uv: number[] }) => Partial<Part>): Uint8Array {
  const places: number[] = [], uv: number[] = [], index: number[] = [];
  for (let s = 0; s < squares; s++) {
    for (const [x, z] of [[0, 0], [1, 0], [1, 1], [0, 1]]) { places.push(s + x, 0, z); uv.push(s % 2 ? 1 - x : x, z); }
    index.push(...[0, 2, 1, 0, 3, 2].map(v => s * 4 + v));
  }
  return elsewhere(rock, p => ({ position: Float32Array.from(places), normal: Float32Array.from(places, (_, i) => i % 3 === 1 ? 1 : 0), index: Uint32Array.from(index), rest: [{ ...p.rest[0], array: Float32Array.from(uv) }], ...more({ places, uv }) }));
}
const without = (keep: (p: Part) => Partial<Part>) => (p: Part): Partial<Part> => ({ ...roofed(p), ...keep(p) });

test("what is new has the colour that it has in the file, also where two colours meet", () => {
  const add = [{ op: "recolor", color: "#1030e0", where: "top", part: "Lid" }], added = (p: Part, more: Partial<Part>, color: number[]) => ({ ...more, color: Float32Array.from({ length: more.position!.length / 3 * 4 }, (_, i) => p.color![i] ?? color[i % 4]) });
  // Red above and green at the sides, with a red roof. The same with paint of a step.
  const kit = elsewhere(crate, p => ({ color: Float32Array.from({ length: p.position.length / 3 * 4 }, (_, i) => i % 4 === 3 || i % 4 === (p.normal[(i >> 2) * 3 + 1] > 0.5 ? 0 : 1) ? 1 : 0) })), top = (p: Part) => { let at = 0; for (let v = 0; v < p.position.length / 3; v++) if (p.normal[v * 3 + 1] > 0.5) at = v; return [...p.color!.subarray(at * 4, at * 4 + 4)]; };
  // A white board across the line between brown and white.
  const half = board(2, () => ({ color: Float32Array.from({ length: 32 }, (_, i) => i < 16 ? [0.3, 0.1, 0, 1][i % 4] : 1) })), across = (p: Part) => ({ position: Float32Array.from([...p.position, 0.6, 0.1, 0.2, 1.4, 0.1, 0.2, 1.4, 0.1, 0.8, 0.6, 0.1, 0.8]), normal: Float32Array.from([...p.normal, ...p.normal.slice(0, 12)]), index: Uint32Array.from([...p.index, 8, 10, 9, 8, 11, 10]), rest: p.rest.map(r => ({ ...r, array: Float32Array.from([...r.array, ...r.array.slice(0, 8)]) })) });
  for (const [asset, name, change, steps] of [[kit, "Lid", (p: Part) => added(p, roofed(p), [1, 0, 0, 1]), undefined], [crate, "Lid", (p: Part) => added(p, roofed(p), top(p)), add], [half, "Rock", (p: Part) => added(p, across(p), [1, 1, 1, 1]), undefined]] as const) {
    let file: Uint8Array;
    const { found, model } = taken(asset, out => file = elsewhere(out, p => p.name === name ? change(p) : undefined), { add: steps });
    assert.deepEqual([found.changed, found.warnings], [[name], []]);
    assert.deepEqual(paints(part(model, name)), paints(part(loadModel(file!), name)));
  }
});

test("each side of a colour border and of a mirrored picture keeps its own", () => {
  const stripes = Float32Array.from({ length: 4 * 4 * 4 }, (_, i) => i % 4 === 3 || i % 4 === 0 || (i >> 4) % 2 ? 1 : 0), tangent = Float32Array.from({ length: 4 * 4 * 4 }, (_, i) => i % 4 === 0 ? (i >> 4) % 2 ? -1 : 1 : i % 4 === 3 ? (i >> 4) % 2 ? 1 : -1 : 0);
  const flag = board(4, () => ({ color: stripes, tangent })), [was] = loadModel(flag).parts, [p] = taken(flag, elsewhere(flag, without(() => ({ color: undefined, tangent: undefined })))).model.parts;
  assert.equal(p.position.length, was.position.length + 18);
  for (let t = 0; t < was.index.length; t++) {
    const v = p.index[t] * 4, o = was.index[t] * 4;
    assert.deepEqual([...p.color!.slice(v, v + 4), p.tangent![v + 3]], [...was.color!.slice(o, o + 4), was.tangent![o + 3]], `corner ${t}`);
  }
  // Untouched there, and still the slider's.
  const { model, set } = taken(flag, out => elsewhere(out, p => roofed(p)), { add: [{ op: "shade", lightness: -0.4 }] });
  assert.notDeepEqual(paints(model.parts[0]), paints(was));
  assert.deepEqual(Object.keys(paints(set({ lightness: 0 }).parts[0])).sort(), Object.keys(paints(was)).sort());
});

test("no side is without a direction for its bumps", () => {
  // A square pushed out: its sides have no area on the picture. Programs leave their tangents out, or let them go along the normal.
  const floor = board(1, () => ({ tangent: Float32Array.from({ length: 16 }, (_, i) => i % 4 === 0 || i % 4 === 3 ? 1 : 0) })), box = (own: boolean) => elsewhere(floor, p => {
    const position = [...p.position], normal = [...p.normal], index = [...p.index], tangent = [...p.tangent!], uv = [...p.rest[0].array];
    for (const [a, b, n] of [[0, 1, [0, 0, -1]], [1, 2, [1, 0, 0]], [2, 3, [0, 0, 1]], [3, 0, [-1, 0, 0]]] as const) {
      const at = position.length / 3;
      for (const [v, y] of [[a, 0], [b, 0], [b, 0.5], [a, 0.5]]) { position.push(p.position[v * 3], y, p.position[v * 3 + 2]); normal.push(...n); uv.push(p.rest[0].array[v * 2], p.rest[0].array[v * 2 + 1]); tangent.push(...n, 1); }
      index.push(at, at + 2, at + 1, at, at + 3, at + 2);
    }
    return { position: Float32Array.from(position), normal: Float32Array.from(normal), index: Uint32Array.from(index), tangent: own ? Float32Array.from(tangent) : undefined, rest: [{ ...p.rest[0], array: Float32Array.from(uv) }] };
  });
  for (const own of [false, true]) {
    const { normal: n, tangent: t } = taken(floor, box(own)).model.parts[0];
    for (let v = 0; v < n.length / 3; v++) { const [x, y, z] = t!.slice(v * 4); assert.ok(Math.abs(Math.hypot(x, y, z) - 1) < 1e-4 && Math.abs(x * n[v * 3] + y * n[v * 3 + 1] + z * n[v * 3 + 2]) < 1e-4, `vertex ${v}: ${[x, y, z]}`); }
  }
});

test("bones without names go by their place in the list", () => {
  const bare = (first: boolean) => {
    const w = new GlbWriter(readGLB(sprout)), { json } = w, joints = json.skins![0].joints;
    for (const j of joints) delete json.nodes![j].name;
    if (first) return w.finish();
    // The same in a file that has one more node in front.
    const move = (n: number) => n + 1;
    json.nodes = [{ name: "sprout", children: json.scenes![0].nodes!.map(move) }, ...json.nodes!.map(n => ({ ...n, ...(n.children ? { children: n.children.map(move) } : {}) }))];
    json.scenes![0].nodes = [0];
    for (const s of json.skins! as { joints: number[]; skeleton?: number }[]) { s.joints = s.joints.map(move); if (s.skeleton !== undefined) s.skeleton++; }
    for (const a of (json as { animations?: { channels: { target: { node: number } }[] }[] }).animations ?? []) for (const c of a.channels) c.target.node++;
    return w.finish();
  };
  assert.deepEqual(taken(bare(true), bare(false)).found.changed, []);
});

test("a thin wall far away is the same, and a small thing far away that has grown is not", () => {
  const at = (x: number, thick: number) => { const w = new GlbWriter(readGLB(boxes({ name: "Wall" }))); w.json.nodes![0].matrix = [10, 0, 0, 0, 0, 3, 0, 0, 0, 0, thick, 0, x, 0.3, x / 3, 1]; return w.finish(); };
  for (let i = 0; i < 12; i++) for (const thick of [0.1, 0.02]) { const wall = at(20.123 + i * 6.7, thick); assert.deepEqual(taken(wall, elsewhere(wall, undefined, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).found.changed, [], `${thick} thick, ${i}`); }
  const knob = elsewhere(rock, p => ({ position: p.position.map((v, i) => v * 0.05 + (i % 3 ? 0 : 1000)) }));
  assert.deepEqual(taken(knob, elsewhere(knob, p => ({ position: p.position.map((v, i) => i % 3 === 1 ? v * 1.1 : v) }))).found.changed, ["Rock"]);
});

test("paint and how far it covers a picture are taken over together", () => {
  const w = dressed(crate, { Lid: { color: checks([200, 160, 90], [120, 80, 30]) } }), higher = (keep: boolean) => (out: Uint8Array) => rewritten(out, p => p.name === "Lid" ? { position: p.position.map((v, i) => i % 3 === 1 ? v * 1.5 : v), ...(keep ? {} : { paint: undefined }) } : {});
  for (const add of [[{ op: "recolor", color: "#1030e0", part: "Lid" }], [{ op: "recolor", color: "#1030e0", part: "Lid", where: "top" }]]) for (const keep of [true, false]) {
    const { now, model, set } = taken(w, higher(keep), { add }), [was, is, off] = [now, model, set({ amount: 0 })].map(m => part(m, "Lid"));
    assert.ok(was.paint);
    assert.deepEqual([paints(is), is.paint && Math.max(...is.paint)], [paints(was), Math.max(...was.paint!)]);
    assert.deepEqual([off.paint, off.look.color], [undefined, part(loadModel(w), "Lid").look.color], "the picture alone again");
  }
});

test("a part that was replaced stays sewn to its neighbour", () => {
  // One rock in two materials: an upper and a lower part with a seam between them.
  const [p] = loadModel(rock).parts, high = (t: number) => (p.position[p.index[t] * 3 + 1] + p.position[p.index[t + 1] * 3 + 1] + p.position[p.index[t + 2] * 3 + 1]) / 3 > 0.55, w = new GlbWriter(readGLB(rock)), [one] = w.json.meshes![0].primitives, half = (up: boolean) => Uint16Array.from(p.index.filter((_, i) => high(i - i % 3) === up));
  w.json.meshes![0].primitives = [false, true].map(up => ({ ...one, indices: w.add(half(up), "SCALAR", { target: 34963 }), material: up ? w.json.materials!.push({ name: "Top" }) - 1 : one.material }));
  const sewn = w.finish(), gaps = (m: Model) => { const body = new Body(m), count = new Map<string, number>(); for (const { part, point } of body.limbs) for (let t = 0; t < part.index.length; t += 3) for (let k = 0; k < 3; k++) { const e = [point[part.index[t + k]], point[part.index[t + (k + 1) % 3]]].sort((a, b) => a - b).join(); count.set(e, (count.get(e) ?? 0) + 1); } return [...count.values()].filter(n => n === 1).length; };
  const { steps, source } = taken(sewn, out => rewritten(out, q => q.primitive ? roofed(q, 0.1) : {}), { add: [{ op: "scale", size: 1.37 }] }), roof = gaps(evaluate(source, steps).model);
  for (const op of ["roughen", "smooth", "cover"]) assert.equal(gaps(evaluate(source, applyPlan(steps, { add: [{ op }] }, partsOf(source))).model) - gaps(evaluate(source, applyPlan(steps.slice(0, 1), { add: [{ op }] }, partsOf(source))).model), roof - gaps(evaluate(source, steps.slice(0, 1)).model), op);
});

test("the nearest vertex is found at once, and is the same as when every one is looked at", () => {
  const { position: p, normal: n, index } = loadModel(rock).parts[0], source = { index, normal: n } as Part, places = p.slice(0, 900).map((v, i) => v * 1.1 + (i % 7) * 0.01 - 0.03), normals = n.slice(0, 900), found = nearest(p, source, places, normals);
  let size = 0;
  for (let k = 0; k < 3; k++) { const all = Array.from(index, v => p[v * 3 + k]); size = Math.max(size, Math.max(...all) - Math.min(...all)); }
  const far = (v: number, i: number) => (p[v * 3] - places[i]) ** 2 + (p[v * 3 + 1] - places[i + 1]) ** 2 + (p[v * 3 + 2] - places[i + 2]) ** 2 + (1 - n[v * 3] * normals[i] - n[v * 3 + 1] * normals[i + 1] - n[v * 3 + 2] * normals[i + 2]) * 1e-6 * size * size;
  for (let i = 0; i < places.length; i += 3) assert.ok(far(found[i / 3], i) <= Math.min(...Array.from(new Set(index), v => far(v, i))) + 1e-12, String(i));
  // A parasol: nearly all of it at one end of its longest side.
  const wide = 40000, sheet = Float32Array.from({ length: wide * 3 }, (_, i) => i % 3 === 1 ? 5 : ((i / 3 | 0) * (i % 3 ? 7919 : 104729) % 10007) / 10007), up = sheet.map((_, i) => i % 3 === 1 ? 1 : 0), all = { index: Uint32Array.from({ length: wide + 1 }, (_, i) => i), normal: Float32Array.of(...up, 0, 1, 0) } as Part, from = process.cpuUsage();
  nearest(Float32Array.of(...sheet, 0, -5, 0), all, sheet.map(v => v + 0.01), up);
  // The time that it has worked, as a busy computer can let it wait for long.
  const { user } = process.cpuUsage(from);
  assert.ok(user < 3e6, `${Math.round(user / 1000)} ms`);
});

test("a light of another colour goes on following how strong it is", () => {
  const lit = (p: Part, more: Partial<Part["look"]>) => p.name === "Lamp" ? { look: { ...p.look, ...more } } : undefined, gives = (m: Model) => { const { emissive, glow } = part(m, "Lamp").look; return emissive.map(e => +(e * glow).toFixed(3)); };
  const { model, set } = taken(bytesOf("lantern"), out => elsewhere(out, p => lit(p, { emissive: [0.1, 0.2, 1] })), { add: [{ op: "glow", part: "Lamp", color: "#ff8800", strength: 3 }] });
  assert.deepEqual([gives(model), gives(set({ strength: 2 })), gives(set({ strength: 0 }))], [[0.3, 0.6, 3], [0.2, 0.4, 2], [0, 0, 0]]);
  // One that was off, and is on in the file.
  const dark = elsewhere(bytesOf("lantern"), p => lit(p, { emissive: [0, 0, 0], glow: 1 }));
  assert.deepEqual(gives(taken(dark, elsewhere(dark, p => lit(p, { emissive: [0.1, 0.2, 1] }))).model), [0.1, 0.2, 1]);
});

test("in an asset with its materials in another order, a shape goes on the one with its name", () => {
  const two = (...list: [string, number?][]) => boxes(...list.map(([material, high], i) => ({ name: "Crate", material, high, ...(i ? { node: 0 } : {}) }))), { steps } = taken(two(["Wood"], ["Iron"]), two(["Wood"], ["Iron", 2]));
  const again = (...names: string[]) => { const { model, warnings } = evaluate(loadModel(two(...names.map((n): [string] => [n]))), steps), one = height(loadModel(two(["Wood"])).parts[0]); return [model.parts.map(p => `${p.look.name} ${(height(p) / one).toFixed(1)}`), warnings.map(w => w.message)]; };
  assert.deepEqual(again("Wood", "Iron"), [["Wood 1.0", "Iron 2.0"], []]);
  assert.deepEqual(again("Iron", "Wood"), [["Iron 2.0", "Wood 1.0"], []]);
  assert.deepEqual(again("Gold", "Wood"), [["Gold 1.0", "Wood 1.0"], ["Crate has other materials in the asset now, so what was taken over for Iron was left out"]]);
});

test("places on a picture in whole numbers become fractions when the file has such", () => {
  const whole = elsewhere(rock, p => ({ rest: [{ ...p.rest[0], integer: "u16", normalized: false, array: p.rest[0].array.map(v => Math.round((v - Math.floor(v)) * 4095)) }] })), back = elsewhere(rock, p => ({ rest: [{ ...p.rest[0], array: p.rest[0].array.map(v => v - Math.floor(v)) }] }));
  const { source, model } = taken(whole, back), at = (m: Model) => [...new Set(Array.from(m.parts[0].index, v => [...m.parts[0].rest[0].array.subarray(v * 2, v * 2 + 2)].map(n => n.toFixed(4)).join()))].sort().join(" ");
  assert.equal(source.parts[0].rest[0].integer, "u16");
  assert.ok(at(loadModel(saveModel(whole, source, model))) === at(loadModel(back)));
  // Whole ones stay as they are.
  assert.equal(taken(whole, elsewhere(whole, p => roofed(p))).model.parts[0].rest[0].integer, "u16");
});

test("asking for Cap never imports cap as well", () => {
  const both = (high: number) => boxes({ name: "Cap", high }, { name: "cap", high, at: 4 });
  assert.deepEqual(highs(taken(both(1), both(2), { only: "Cap" })), [2, 1]);
  assert.throws(() => taken(both(1), both(2), { only: "CAP" }), /Cap.*cap/);
});
