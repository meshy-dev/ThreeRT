// Parts that come back from another program: which part is which, what of it is taken over, and what goes on working.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GlbWriter, readGLB } from "../asset/glb.ts";
import { Body, loadModel, saveModel, type Model, type Part } from "../asset/model.ts";
import { addParts, partsIn } from "../asset/parts.ts";
import { takeParts } from "../asset/take.ts";
import { evaluate, variant, withParts, type Plan } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";
import { bytesOf, checks, dressed, elsewhere, raw, roofed } from "./samples.ts";

const dir = mkdtempSync(join(tmpdir(), "edit-parts-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let folders = 0;
function project() {
  const project = join(dir, String(folders++));
  cpSync(join(import.meta.dirname, "../sample/rock-yard/assets"), join(project, "assets"), { recursive: true });
  return new Store(project);
}
const crate = "assets/crate.glb", lantern = "assets/lantern.glb", rock = "assets/rock.glb", sprout = "assets/sprout.glb";
const part = (m: Model, name: string) => m.parts.find(p => p.name === name)!;
const size = (m: Model, name?: string) => { const b = new Body(m), { min, max } = b.bounds(b.mask(name)); return max.map((v, i) => +(v - min[i]).toFixed(3)); };
/** The asset as it is now, as a model and as a file. */
const now = (s: Store, key: string, copy?: string) => evaluate(s.source(key).model, s.get(key).steps, copy).model;
const out = (s: Store, key: string) => new Uint8Array(readFileSync(s.handOut(key, join(s.project, "out"))[0].path));
const only = (name: string, change: (p: Part) => Partial<Part> | null) => (p: Part) => p.name === name ? change(p) : undefined;
let names = 0;
/** What a file makes of an asset without edits. */
function taken(bytes: Uint8Array, other: Uint8Array, name?: string) {
  const source = loadModel(bytes), found = takeParts({ bytes, model: source }, source, other, name), id = "test" + names++;
  addParts(id, found.file);
  return { source, found, steps: withParts([], id, {}), ...evaluate(source, withParts([], id, {})) };
}
/** Whether a surface is that of another model, in the asset's space and wherever its vertices are written. */
function sameSurface(a: Model, b: Model, name: string, theirs = name) {
  // A node that mirrors its vertices has the corners of its faces the other way round.
  const [x, y] = [part(a, name), part(b, theirs)].map(p => { const body = new Body({ parts: [p], skipped: [] }), [{ point, mirrored }] = body.limbs; return Array.from(p.index, (_, i) => p.index[mirrored && i % 3 ? i - i % 3 + 3 - i % 3 : i]).map(i => [0, 1, 2].map(k => body.p[point[i] * 3 + k])); });
  assert.equal(x.length, y.length, `${name}: corners`);
  for (const [i, v] of x.entries()) for (let k = 0; k < 3; k++) assert.ok(Math.abs(v[k] - y[i][k]) < 1e-5, `${name}: corner ${i} is at ${v}, not ${y[i]}`);
}

test("only what the other program has changed is taken over, and the rest still follows its sliders", () => {
  const s = project();
  s.apply(crate, { add: [{ op: "taper", part: "Box", top: 0.5 }, { op: "cover", with: "moss", part: "Lid", where: "all" }] }, {}, "cli");
  const back = elsewhere(out(s, crate), only("Lid", p => roofed(p))), done = s.replace(crate, back, {}, { note: "a roof" });
  assert.deepEqual([done.version, done.steps.map(x => x.id), done.change.partsChanged, done.kept, done.warnings], [2, ["taper1", "cover1", "replace1"], ["Lid"], [], []]);
  sameSurface(now(s, crate), loadModel(back), "Lid");
  assert.ok(part(now(s, crate), "Lid").color!.length / 4 === part(now(s, crate), "Lid").position.length / 3, "the moss came back with the lid");
  // The box is not in the file with parts, so its slider goes on working.
  const box = raw(part(now(s, crate), "Box").position), lid = part(now(s, crate), "Lid").position;
  s.set(crate, "taper1", "top", 1);
  assert.notDeepEqual(raw(part(now(s, crate), "Box").position), box);
  assert.ok(raw(part(now(s, crate), "Lid").position).equals(raw(lid)));
  // Steps after it work on the new shape, undo and redo go through all of it.
  s.apply(crate, { add: [{ op: "scale", height: 2 }] }, {}, "cli");
  assert.ok(size(now(s, crate), "Lid")[1] > 0.6);
  for (const _ of [1, 2, 3]) s.move(crate, -1);
  assert.deepEqual(s.get(crate).steps.map(x => x.id), ["taper1", "cover1"]);
  s.move(crate, 1);
  sameSurface(now(s, crate), loadModel(back), "Lid");
  assert.equal(s.get(crate).history[1].note, "a roof");
  // The finished file has the new shape, in the asset's own nodes.
  const file = loadModel(out(s, crate));
  sameSurface(file, loadModel(back), "Lid");
  assert.deepEqual(file.parts.map(p => p.id), s.source(crate).model.parts.map(p => p.id));
});

test("a file that has changed nothing changes nothing", () => {
  const s = project();
  for (const key of [crate, lantern, rock]) {
    s.apply(key, { add: [{ op: "roughen", amount: 0.04 }, { op: "cover", with: "snow", where: "top" }] }, {}, "cli");
    for (const by of [undefined, [0, 0, -2, 0, 0, 2, 0, 0, 2, 0, 0, 0, 5, 1, -3, 1]]) {
      const r = s.replace(key, elsewhere(out(s, key), undefined, by), {});
      assert.deepEqual([r.changed, r.version, r.change.partsChanged], [false, 1, []], `${key} ${by}`);
    }
  }
  assert.ok(!existsSync(join(s.folder, "parts")));
});

test("parts are found by name, by a name that is nearly the same, and by their place", () => {
  // Baked into other nodes, mirrored ones too, and with the endings that programs give to the second of a name.
  const bytes = bytesOf("lantern"), plain = loadModel(bytes);
  for (const by of [undefined, [3, 0, 0, 0, 0, 3, 0, 0, 0, 0, 3, 0, 1, 2, 3, 1], [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]]) {
    const back = elsewhere(bytes, p => ({ ...(p.name === "Cap" ? roofed(p) : {}), name: p.name + ".001" }), by), { found, model } = taken(bytes, back);
    assert.deepEqual(found.changed, ["Cap"], String(by));
    sameSurface(model, loadModel(back), "Cap", "Cap.001");
    for (const p of plain.parts) if (p.name !== "Cap") assert.equal(part(model, p.name), part(evaluate(plain, []).model, p.name) && model.parts.find(q => q.id === p.id));
    // Faces and normals still agree as much as they did, also when the file has mirrored them.
    const along = ({ normal, position: v, index }: Part) => Array.from({ length: index.length / 3 }, (_, t) => {
      const [a, b, c] = [0, 1, 2].map(k => index[t * 3 + k] * 3), u = [0, 1, 2].map(k => v[b + k] - v[a + k]), w = [0, 1, 2].map(k => v[c + k] - v[a + k]);
      return Math.sign((u[1] * w[2] - u[2] * w[1]) * normal[a] + (u[2] * w[0] - u[0] * w[2]) * normal[a + 1] + (u[0] * w[1] - u[1] * w[0]) * normal[a + 2]);
    });
    assert.deepEqual(along(part(model, "Cap")).slice(0, -2), along(part(plain, "Cap")));
  }
  // Two wheels that the asset calls Wheel and Wheel 2 and the other program Wheel.004 and Wheel.007.
  const wheels = (names: string[], high = [1, 1]) => elsewhere(bytesOf("crate"), p => { const i = p.name === "Box" ? 0 : 1; return { name: names[i], look: { ...p.look, name: "Rubber" }, position: p.position.map((v, k) => k % 3 === 1 ? v * high[i] : v) }; });
  const { model, source } = taken(wheels(["Wheel", "Wheel"]), wheels(["Wheel.007", "Wheel.004"], [1, 3]));
  const [a, b] = source.parts.map((p, i) => ({ was: size({ parts: [p], skipped: [] })[1], now: size({ parts: [model.parts[i]], skipped: [] })[1] }));
  assert.deepEqual([a.now / a.was, b.now / b.was].map(v => Math.round(v)).sort(), [1, 3]);
});

test("a file with one part alone, one under another name, and one that is no part of it", () => {
  const s = project(), lid = elsewhere(bytesOf("crate"), p => p.name === "Lid" ? roofed(p) : null), other = elsewhere(bytesOf("crate"), p => p.name === "Lid" ? { ...roofed(p), name: "Cover" } : null);
  assert.deepEqual([s.replace(crate, lid, {}, { dry: true }).kept, s.get(crate).version, existsSync(s.folder)], [["Box"], 0, false], "a dry run writes nothing");
  assert.throws(() => s.replace(crate, other, {}), /a part that the asset does not have: Cover.*\(Box, Lid\).*--part/s);
  assert.deepEqual(s.replace(crate, other, {}, { part: "lid" }).change.partsChanged, ["Lid"]);
  // A whole file, of which only one part is wanted.
  const both = elsewhere(bytesOf("crate"), p => roofed(p));
  assert.deepEqual(s.replace(crate, both, {}, { part: "Box" }).change.partsChanged, ["Box"]);
  assert.throws(() => s.replace(crate, lid, {}, { part: "Roof" }), /no part Roof. Parts: Box, Lid/);
  assert.throws(() => s.replace(crate, bytesOf("lantern"), {}), /New parts can't be added yet/);
  assert.throws(() => s.replace(crate, new Uint8Array(40), {}), /not a GLB/);
  const broken = (change: Partial<Part>) => elsewhere(bytesOf("crate"), only("Lid", () => change));
  assert.throws(() => s.replace(crate, broken({ index: Uint32Array.of(0, 1, 9999) }), {}), /Lid is broken/);
  assert.throws(() => s.replace(crate, broken({ position: part(s.source(crate).model, "Lid").position.map((v, i) => i === 4 ? NaN : v) }), {}), /Lid is broken/);
  const packed = readGLB(lid);
  packed.json.meshes![0].primitives[0].extensions = { KHR_draco_mesh_compression: {} };
  assert.throws(() => s.replace(crate, new GlbWriter(packed).finish(), {}), /Draco.*without compression/s);
});

test("the material's numbers come along, alone or with a shape, but not those for a picture that is missing", () => {
  const s = project();
  s.apply(crate, { add: [{ op: "scale", height: 2 }] }, {}, "cli");
  const red = s.replace(crate, elsewhere(out(s, crate), only("Lid", p => ({ look: { ...p.look, color: [1, 0, 0], roughness: 0.1 } }))), {}), look = part(now(s, crate), "Lid").look;
  assert.deepEqual([look.color, look.roughness, red.change.partsChanged], [[1, 0, 0], 0.1, ["Lid"]]);
  s.set(crate, "scale1", "height", 1);
  assert.equal(size(now(s, crate), "Lid")[1], size(s.source(crate).model, "Lid")[1], "its shape still follows the slider");
  const picture = s.replace(crate, elsewhere(out(s, crate), only("Box", p => ({ look: { ...p.look, textured: true, color: [1, 1, 1] } }))), {});
  assert.equal(picture.changed, false);
  assert.match(picture.warnings[0].message, /^The picture for Box's colour is missing in the file, so it was not taken over/);
});

test("a file that comes back again takes the place of the one before, as far as it has all of it", () => {
  const s = project(), files = () => readdirSync(join(s.folder, "parts")).length;
  s.apply(crate, { add: [{ op: "taper", top: 0.8 }] }, {}, "cli");
  s.replace(crate, elsewhere(out(s, crate), only("Lid", p => roofed(p))), {});
  const back = elsewhere(out(s, crate), only("Box", p => roofed(p, 0.5))), two = s.replace(crate, back, {});
  assert.deepEqual([two.steps.map(x => x.id), files()], [["taper1", "replace1"], 2]);
  for (const name of ["Box", "Lid"]) sameSurface(now(s, crate), loadModel(back), name);
  // One that has only a part of it goes on top, or the rest would be lost.
  assert.deepEqual(s.replace(crate, elsewhere(out(s, crate), p => p.name === "Lid" ? roofed(p) : null), {}).steps.map(x => x.id), ["taper1", "replace1", "replace2"]);
  assert.equal(part(now(s, crate), "Box").position.length, part(loadModel(back), "Box").position.length);
  // Back to how it was before the first file.
  s.move(crate, -1);
  assert.deepEqual(s.replace(crate, elsewhere(saveModel(s.source(crate).bytes, s.source(crate).model, evaluate(s.source(crate).model, s.get(crate).steps.slice(0, 1)).model)), {}).steps.map(x => x.id), ["taper1"]);
  // Two files under the same step name are two shapes.
  assert.notEqual(variant(two.steps), variant(s.get(crate).steps));
});

test("a warning about an older file says what is left to do", () => {
  const s = project();
  s.apply(crate, { add: [{ op: "scale", part: "Lid", size: 1.2 }] }, {}, "cli");
  const old = out(s, crate);
  s.set(crate, "scale1", "size", 1.4);
  const back = elsewhere(old, p => p.name === "Lid" ? roofed(p) : undefined), told = (how: object) => s.replace(crate, back, {}, { dry: true, ...how }).warnings.map(w => w.message).join();
  s.apply(crate, { add: [{ op: "taper", part: "Box", top: 0.8 }] }, {}, "cli");
  assert.match(told({}), /Box is as it was in version \d.* are gone\. Take over only the part that you have changed, with --part\./);
  assert.match(told({ dry: false }), /are gone\. Undo this, and take over only/);
  s.move(crate, -1);
  assert.match(s.replace(crate, old, {}, { part: "Lid", dry: true }).warnings.map(w => w.message).join(), /^Lid is as it was in version 1\..* are gone\. Export it again, and make the change on that file\.$/);
});

test("what the other program does not write comes from the nearest place on the old surface", () => {
  const bytes = bytesOf("rock"), source = loadModel(bytes), [p] = source.parts, count = p.position.length / 3;
  // Paint, and numbers that the game has given to every vertex. Both go by the height.
  const paint = Float32Array.from({ length: count * 4 }, (_, i) => i % 4 === 3 ? 1 : p.position[(i >> 2) * 3 + 1] > 0.3 ? 1 : 0.25), wind = Float32Array.from({ length: count }, (_, i) => p.position[i * 3 + 1]);
  const { found, steps } = taken(bytes, elsewhere(bytes, q => ({ ...roofed(q), color: undefined, rest: [] })));
  assert.deepEqual(found.warnings, []);
  const shown: Model = { ...source, parts: [{ ...p, color: paint, rest: [...p.rest, { name: "game:wind", array: wind, size: 1 }] }] }, { model } = evaluate(shown, steps), [q] = model.parts, now = q.position.length / 3;
  assert.equal(now, count + 6);
  assert.deepEqual(q.rest.map(r => [r.name, r.array.length / r.size]), shown.parts[0].rest.map(r => [r.name, now]));
  const own = q.rest.at(-1)!.array;
  for (let i = 0; i < count; i++) assert.deepEqual([own[i], q.color![i * 4]], [wind[i], paint[i * 4]], `vertex ${i}`);
  assert.ok(q.rest[0].array.every(Number.isFinite));
});

/** The sprout, which hangs on bones, with another surface or another order of its bones. */
function bent(bytes: Uint8Array, change: (p: Part) => Partial<Part>, order?: (n: number) => number): Uint8Array {
  const before = loadModel(bytes), after = { ...before, parts: before.parts.map(p => ({ ...p, ...change(p) })) }, file = saveModel(bytes, before, after);
  if (!order) return file;
  const glb = readGLB(file), w = new GlbWriter(glb), joints = w.json.skins![0].joints, at = joints.map((_, i) => order(i));
  for (const s of w.json.skins!) { delete s.inverseBindMatrices; s.joints = at.map(i => joints[i]); }
  for (const [i, p] of loadModel(glb).parts.entries()) {
    const j = p.rest.find(r => r.name === "JOINTS_0")!;
    w.json.meshes![w.json.nodes![after.parts[i].node].mesh!].primitives[p.primitive].attributes.JOINTS_0 = w.add(Uint8Array.from(j.array, n => at.indexOf(n)), "VEC4", { target: 34962 });
  }
  return w.finish();
}

test("what hangs on bones keeps hanging on them", () => {
  const s = project(), was = s.source(sprout).model, p = was.parts[0];
  assert.ok(p.skinned);
  s.replace(sprout, bent(s.source(sprout).bytes, q => roofed(q)), {});
  /** How much each bone moves the corners of the triangles that the asset has. */
  const pulls = (x: Part) => { const j = bones(x), w = weights(x); return Array.from(x.index.slice(0, p.index.length), v => [0, 1, 2, 3].filter(k => w[v * 4 + k] > 0).map(k => `${j[v * 4 + k]}: ${w[v * 4 + k].toFixed(4)}`).sort().join()); };
  const q = now(s, sprout).parts[0], weights = (x: Part) => x.rest.find(r => r.name === "WEIGHTS_0")!.array, bones = (x: Part) => x.rest.find(r => r.name === "JOINTS_0")!.array;
  assert.deepEqual(pulls(q), pulls(p));
  assert.equal(weights(q).length / 4, q.position.length / 3);
  // The other program has written its bones the other way round.
  const n = readGLB(s.source(sprout).bytes).json.skins![0].joints.length, turned = takeParts(s.source(sprout), was, bent(s.source(sprout).bytes, x => roofed(x), i => n - 1 - i));
  addParts("turned", turned.file);
  assert.deepEqual(pulls(partsIn("turned")[0].shape!), pulls(p));
  assert.throws(() => s.replace(sprout, elsewhere(s.source(sprout).bytes, x => roofed(x, 0.6)), {}), /hangs on bones in the asset and not in the file/);
});

test("an animated object that was scaled before keeps its size, and the scale stays a slider", () => {
  const s = project();
  s.apply(sprout, { add: [{ op: "scale", size: 2 }] }, {}, "cli");
  const file = out(s, sprout), back = bent(file, q => roofed(q, 0.1)), tall = size(loadModel(back))[1];
  s.replace(sprout, back, {});
  assert.ok(Math.abs(size(now(s, sprout))[1] - tall) < 0.01, `${size(now(s, sprout))[1]}, not ${tall}`);
  s.set(sprout, "scale1", "size", 1);
  assert.ok(Math.abs(size(now(s, sprout))[1] - tall / 2) < 0.01, `${size(now(s, sprout))[1]}, not ${tall / 2}`);
  assert.ok(Math.abs(size(loadModel(out(s, sprout)))[1] - tall / 2) < 0.01, "in the finished file too");
});

test("shape keys that the game moves have to stay", () => {
  const w = new GlbWriter(readGLB(bytesOf("rock"))), [p] = loadModel(bytesOf("rock")).parts, one = w.json.meshes![0].primitives[0];
  one.targets = [{ POSITION: w.add(p.position.map(v => v * 0.1), "VEC3", { target: 34962, bounds: true }) }];
  const keyed = w.finish(), { model } = taken(keyed, elsewhere(keyed, q => ({ ...roofed(q), targets: q.targets.map(t => ({ POSITION: roofed({ ...q, position: t.POSITION, rest: [] }).position! })) })));
  assert.equal(model.parts[0].targets[0].POSITION.length, model.parts[0].position.length);
  assert.throws(() => taken(keyed, elsewhere(keyed, q => ({ ...roofed(q), targets: [] }))), /1 shape keys in the asset and none in the file/);
});

test("one copy alone, and a plan that takes the step out again", () => {
  const s = project(), roof = elsewhere(bytesOf("rock"), p => roofed(p)), tall = (copy: string) => size(now(s, rock, copy))[1];
  s.noteCopies(rock, ["rock#1", "rock#2"].map(id => ({ id, up: [0, 1, 0] })));
  const before = tall("rock#2");
  assert.deepEqual(s.replace(rock, roof, s.place(rock, ["rock#1"])).steps[0].on, ["rock#1"]);
  assert.ok(tall("rock#1") > before + 0.2);
  assert.equal(tall("rock#2"), before);
  const bad = (plan: Plan) => { try { s.apply(rock, plan, {}, "note"); } catch (e) { return e as Error & { problems: { example: Plan }[] }; } throw new Error("accepted"); };
  assert.match(bad({ add: [{ op: "replace" }] }).message, /takes its parts from a file.*threert edit replace/);
  const refused = bad({ change: [{ step: "replace1", size: 2 }] });
  assert.match(refused.message, /nothing to change/);
  // A model that is shown how to put it right must not throw the work away.
  assert.deepEqual(s.apply(rock, refused.problems[0].example, {}, "note").steps.map(x => x.id), ["replace1", "scale1"]);
  assert.deepEqual(s.apply(rock, { remove: ["replace1", "scale1"] }, {}, "note").steps, []);
});

test("bumps that one file took away stay away when the next one has the old colour again", () => {
  const s = project(), [red, blue, bumps] = [[200, 0, 0], [0, 0, 200], [128, 128, 255]].map(c => checks(c, [90, 90, 90]));
  writeFileSync(join(s.project, crate), dressed(bytesOf("crate"), { Lid: { color: red, bumps } }));
  for (const color of [blue, red]) s.replace(crate, dressed(bytesOf("crate"), { Lid: { color } }), {});
  assert.equal(part(now(s, crate), "Lid").look.pictures?.bumps, null);
});

test("a step whose file with parts is lost warns, and can be taken out", () => {
  const s = project(), done = s.replace(crate, elsewhere(bytesOf("crate"), only("Lid", p => roofed(p))), {}), file = join(s.folder, "parts", done.steps[0].file + ".glb");
  rmSync(file);
  assert.throws(() => s.parts(done.steps), /is not there, and replace1/);
  writeFileSync(file, bytesOf("rock"));
  assert.throws(() => s.parts(done.steps), /is not what it was/);
  // As in a session that has never seen it.
  const lost = [{ ...done.steps[0], file: "0123456789abcdef" }], { model, warnings } = evaluate(s.source(crate).model, lost);
  assert.deepEqual([model.parts.every((p, i) => p === s.source(crate).model.parts[i]), warnings[0].step], [true, "replace1"]);
  assert.match(warnings[0].message, /is not there any more, was changed, or is from a newer ThreeRT, so this step changed nothing/);
  assert.deepEqual(s.apply(crate, { remove: ["replace1"] }, {}, "cli").steps, []);
});

test("a file with parts from a newer ThreeRT is refused, and nothing in it is passed over", () => {
  const s = project(), [step] = s.replace(crate, elsewhere(bytesOf("crate"), only("Lid", p => roofed(p))), {}).steps, folder = join(s.folder, "parts"), glb = readGLB(readFileSync(join(folder, step.file + ".glb")));
  (glb.json.asset as any).extras.parts[0].look = { doubleSided: true };
  const bytes = new GlbWriter(glb).finish(), file = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  writeFileSync(join(folder, file + ".glb"), bytes);
  assert.throws(() => s.parts([{ ...step, file }]), /has doubleSided for replace1, which this ThreeRT does not know\. If a newer/);
});
