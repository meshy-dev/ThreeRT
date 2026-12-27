// The editor's paint in a finished file: every program shows the same colours, and nothing in it is the editor's own.
import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { GlbWriter, readFloats, readGLB, type Gltf, type GltfMaterial } from "../asset/glb.ts";
import { covering, hexToLinear, linearToHex, loadModel, saveModel, type Model } from "../asset/model.ts";
import { pictureIn, type Picture } from "../asset/pictures.ts";
import { applyPlan, evaluate, type Plan } from "../asset/plan.ts";
import { plainColours } from "../tool/colours.ts";
import { bytesOf, checks, dressed, partsOf } from "./samples.ts";

const crate = bytesOf("crate"), GREEN = checks([40, 160, 60], [25, 110, 40]);
/** What an edit makes of a file: the tinted one, the model that knows what is paint, and the finished one. */
async function painted(bytes: Uint8Array, add: Plan["add"]) {
  const source = loadModel(bytes), { model } = evaluate(source, applyPlan([], { add }, partsOf(source))), tinted = saveModel(bytes, source, model);
  return { tinted, model, ...await plainColours(tinted, model) };
}
const material = (bytes: Uint8Array, change: (m: GltfMaterial) => void) => { const w = new GlbWriter(readGLB(bytes)); w.json.materials!.forEach(change); return w.finish(); };
/** The picture is all the colour that there is. */
const pictured = (paint: Parameters<typeof dressed>[1]) => material(dressed(crate, paint), m => { if (m.pbrMetallicRoughness?.baseColorTexture) m.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1]; });
const named = (m: Model, name: string) => m.parts.find(p => p.name === name)!, part = (bytes: Uint8Array, name: string) => named(loadModel(bytes), name);
/** The picture that a part has in a file, and how many the file holds. */
const pictureOf = (bytes: Uint8Array, name: string) => pictureIn(readGLB(bytes), part(bytes, name).material) as Picture, pictures = (bytes: Uint8Array) => readGLB(bytes).json.images!.length;
/** The file with other places on the picture. `i` counts the numbers of a part, 8 for each side. */
const placed = (bytes: Uint8Array, to: (v: number, i: number, name: string) => number) => { const own = loadModel(bytes); return saveModel(bytes, own, { ...own, parts: own.parts.map(p => ({ ...p, rest: p.rest.map(r => ({ ...r, array: r.array.map((v, i) => to(v, i, p.name)) })) })) }); };
/** Six sides, each with a sixth of the picture. */
const side = (v: number, i: number) => i & 1 ? ((i / 24 | 0) + 0.05 + v * 0.9) / 2 : ((i >> 3) % 3 + 0.05 + v * 0.9) / 3;
/** The lid with a picture and other triangles, three corners each. */
const shaped = (picture: Uint8Array, at: number[], uv: number[]) => { const w = new GlbWriter(readGLB(pictured({ Lid: picture }))), p = w.json.meshes![part(crate, "Lid").mesh].primitives[0]; delete p.indices; p.attributes = { POSITION: w.add(Float32Array.from(at), "VEC3", { target: 34962, bounds: true }), TEXCOORD_0: w.add(Float32Array.from(uv), "VEC2", { target: 34962 }) }; return w.finish(); };
/** How red the first pixel of the lid's picture is when the lid is painted #d02020, which has 208. */
const firstRed = async (bytes: Uint8Array) => (await sharp(pictureOf((await painted(bytes, [{ op: "recolor", color: "#d02020", part: "Lid" }])).bytes, "Lid").bytes).raw().toBuffer())[0];
const attributes = (bytes: Uint8Array) => readGLB(bytes).json.meshes!.flatMap(m => m.primitives.flatMap(p => Object.keys(p.attributes)));

/** The colours of a part in the middle of its triangles, as any program works them out: colour times picture. */
async function seen(bytes: Uint8Array, name: string): Promise<{ hex: string; clear: number }[]> {
  const p = part(bytes, name), picture = pictureIn(readGLB(bytes), p.material) as Picture | undefined, uv = p.rest.find(r => r.name === "TEXCOORD_0")!.array, out = [];
  const image = picture && await sharp(picture.bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true }), { wrapS = 10497 } = picture?.sampler ?? {}, { offset = [0, 0], scale = [1, 1], rotation = 0 } = picture?.info.extensions?.KHR_texture_transform ?? {}, [cos, sin] = [Math.cos(rotation), Math.sin(rotation)];
  for (let t = 0; t < p.index.length; t += 3) {
    const mid = (a: Float32Array, size: number, k: number) => (a[p.index[t] * size + k] + a[p.index[t + 1] * size + k] + a[p.index[t + 2] * size + k]) / 3, of = [255, 255, 255, 255];
    if (image) {
      const { data, info: { width: n } } = image, [u, v] = [0, 1].map(k => mid(uv, 2, k) * scale[k]), [x, y] = [cos * u + sin * v, cos * v - sin * u].map((w, k) => { const v = Math.floor((w + offset[k]) * n), at = (v % n + n) % n; return wrapS === 33071 ? Math.min(n - 1, Math.max(0, v)) : wrapS === 33648 && Math.floor(v / n) & 1 ? n - 1 - at : at; });
      of.splice(0, 4, ...data.subarray((y * n + x) * 4, (y * n + x) * 4 + 4));
    }
    const linear = hexToLinear("#" + of.slice(0, 3).map(v => v.toString(16).padStart(2, "0")).join(""));
    out.push({ hex: linearToHex(linear.map((v, k) => v * p.look.color[k] * (p.color ? mid(p.color, 4, k) : 1))), clear: of[3] });
  }
  return out;
}
const channels = (hex: string) => [1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16));
const share = (list: { hex: string }[], is: (r: number, g: number, b: number) => boolean) => list.filter(({ hex }) => { const [r, g, b] = channels(hex); return is(r, g, b); }).length / list.length;
const isRed = (r: number, g: number, b: number) => r > 110 && r > 3 * g && r > 3 * b, isGreen = (r: number, g: number, b: number) => g > 90 && g > 2 * r && g > 2 * b;

test("red paint on a green picture is red in every program, and the grain is still there", async () => {
  const { tinted, bytes, left } = await painted(pictured({ Lid: GREEN, Box: GREEN }), [{ op: "recolor", color: "#d02020", part: "Lid" }]);
  assert.equal(share(await seen(tinted, "Lid"), isRed), 0, "it was nearly black");
  const now = await seen(bytes, "Lid");
  assert.deepEqual([left, share(now, isRed), part(bytes, "Lid").color], [[], 1, undefined]);
  // The picture still has its light and its dark checks.
  const { channels: [r] } = await sharp(pictureOf(bytes, "Lid").bytes).stats();
  assert.ok(r.max > r.min * 1.15, `${r.min} to ${r.max}`);
  // The other part has the picture that it had.
  assert.ok(Buffer.from(pictureOf(bytes, "Box").bytes).equals(GREEN));
  assert.equal(share(await seen(bytes, "Box"), isGreen), 1);
});

test("parts that share a picture get one new picture together", async () => {
  const together = (bytes: Uint8Array, scale: number[]) => { const both = { bytes, extensions: { KHR_texture_transform: { scale } } }, w = new GlbWriter(readGLB(pictured({ Lid: both, Box: both }))), [one, other] = w.json.materials!.slice(-2).map(m => m.pbrMetallicRoughness!.baseColorTexture!); other.index = one.index; return w.finish(); };
  // Two paints, each with its half of the picture. Then one paint, on a picture that repeats and is a little lighter where the lid begins,
  // and on one with a light top, which is half of the flat lid and a sixth of the box.
  const halves = placed(together(GREEN, [1, 1]), (v, i, name) => i & 1 ? v : (v + (name === "Lid" ? 0 : 1)) / 2), red = { op: "recolor", color: "#d02020" }, both = [{ ...red, part: "Lid" }, { op: "recolor", color: "#2040d0", part: "Box" }];
  const tiled = placed(together(checks([40, 160, 60], [42, 164, 62]), [9, 9]), (v, i, name) => i & 1 || name === "Box" ? v : v + 0.015);
  const topped = placed(together(checks([40, 160, 60], [40, 150, 60], 64, ({ data }) => { for (let i = 0; i < 2048; i++) if (i % 64 > 42) data.set([80, 220, 100], i * 4); }), [1, 1]), side);
  for (const [source, add] of [[halves, both], [tiled, [red]], [topped, [red]]] as const) {
    const { bytes, left } = await painted(source, [...add]);
    assert.deepEqual([left, pictures(bytes) - pictures(source), share(await seen(bytes, "Lid"), isRed), share(await seen(bytes, "Box"), isGreen)], [[], 1, 1, 0]);
  }
  // The halves touch, and each has its colour up to its last pixel, also at the edge of the picture.
  const data = await sharp(pictureOf((await painted(halves, both)).bytes, "Lid").bytes).ensureAlpha().raw().toBuffer();
  for (let i = 0; i < 64 * 64; i++) assert.equal(data[i * 4] > 2 * data[i * 4 + 2], i % 64 < 32, `${i % 64}, ${i >> 6}`);
});

test("objects of one form with one paint share a new picture, and paint on another side of one of them changes no other", async () => {
  // Two boxes and two lids. The boxes have a dark top, and the lids are all on a light place of the same picture.
  const w = new GlbWriter(readGLB(placed(pictured({ Box: checks([200, 200, 200], [190, 190, 190], 64, ({ data }) => { for (let i = 0; i < 2048; i++) if (i % 64 > 42) data.set([40, 40, 40], i * 4); }) }), (v, i, name) => side(v, name === "Box" ? i : i % 8)))), { nodes, meshes, scenes } = w.json, [lid, box] = ["Lid", "Box"].map(n => part(crate, n)), red = { op: "recolor", color: "#d02020" };
  meshes![lid.mesh].primitives[0].material = meshes![box.mesh].primitives[0].material;
  for (const { node, mesh, name } of [lid, box]) scenes![0].nodes!.push(nodes!.push({ ...nodes![node], name: name + " 2", mesh }) - 1);
  const source = w.finish(), { bytes, model } = await painted(source, [{ ...red, part: "Box", where: "top" }, { op: "recolor", color: "#2040d0", part: "Box 2", where: "sides" }]), p = named(model, "Box"), full = covering(p.paint!, p.color);
  assert.equal((await seen(bytes, "Box")).filter((_, t) => [0, 1, 2].every(k => full[p.index[t * 3 + k]] > 0.99)).filter(({ hex }) => channels(hex)[0] < 200).length, 0);
  assert.equal(pictures((await painted(source, [red])).bytes) - pictures(source), 2);
});

test("two paints on one place of a picture get a picture each, so that a fine grain stays", async () => {
  const fine = { bytes: checks([200, 196, 188], [194, 190, 182]) }, w = new GlbWriter(readGLB(pictured({ Lid: fine, Box: fine }))), [one, other] = w.json.materials!.slice(-2).map(m => m.pbrMetallicRoughness!.baseColorTexture!);
  other.index = one.index;
  const { bytes, left } = await painted(w.finish(), [{ op: "recolor", color: "#d02020", part: "Lid" }, { op: "recolor", color: "#2040d0", part: "Box" }]);
  assert.deepEqual([left, ["Lid", "Box"].map(n => part(bytes, n).look.textured)], [[], [true, true]]);
});

test("64 identical panels need one coat, not 64 turns round the picture", async () => {
  const pic = checks([40, 160, 60], [25, 110, 40], 64, ({ data }) => { data[3] = 0; });
  const w = new GlbWriter(readGLB(pictured({ Lid: pic }))), j = w.json, p = j.meshes![1].primitives[0];
  j.materials![p.material!].alphaMode = "MASK";
  p.attributes = {
    POSITION: w.add(Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0), "VEC3", { bounds: true, target: 34962 }),
    TEXCOORD_0: w.add(Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1), "VEC2", { target: 34962 }),
  };
  p.indices = w.add(Uint16Array.of(0, 1, 2, 2, 1, 3), "SCALAR", { target: 34963 });
  j.nodes = Array.from({ length: 64 }, (_, i) => ({ name: "Tile" + i, mesh: 1, translation: [1.1 * i, 0, 0] }));
  j.scenes![0].nodes = j.nodes.map((_, i) => i);
  const source = w.finish(), { bytes, left } = await painted(source, [{ op: "recolor", color: "#d02020", above: 0.5 }]);
  assert.equal(left.length, 0);
  assert.equal(pictures(bytes) - pictures(source), 1);
  const data = await sharp(pictureOf(bytes, "Tile0").bytes).ensureAlpha().raw().toBuffer();
  assert.ok(data[(53 * 64 + 8) * 4] > 200);
});

test("one paint on a picture that repeats needs no places on it, also when the part's list has vertices of another part", async () => {
  const glb = readGLB(pictured({ Lid: { bytes: GREEN, extensions: { KHR_texture_transform: { scale: [9, 9] } } } })), w = new GlbWriter(glb), { attributes } = w.json.meshes![part(crate, "Lid").mesh].primitives[0];
  for (const [name, size] of [["POSITION", 3], ["NORMAL", 3], ["TEXCOORD_0", 2]] as const) { const { array } = readFloats(glb, attributes[name]); attributes[name] = w.add(Float32Array.of(...array, ...Array(size).fill(9)), `VEC${size}`, { target: 34962, bounds: size === 3 }); }
  const { bytes, left } = await painted(w.finish(), [{ op: "recolor", color: "#d02020", part: "Lid" }]);
  assert.deepEqual([left, part(bytes, "Lid").look.textured, share(await seen(bytes, "Lid"), isRed)], [[], true, 1]);
});

test("paint that a picture which repeats can't take is named, however little it is, and the rest keeps the picture", async () => {
  const tiled = { bytes: GREEN, extensions: { KHR_texture_transform: { scale: [3, 3] } } }, rock = dressed(bytesOf("rock"), { Rock: tiled });
  assert.match((await painted(rock, [{ op: "recolor", color: "#d02020", above: 0.9 }])).left.join(), /^Rock: its picture repeats.* about \d+ % of it/);
  const { bytes, left, model } = await painted(pictured({ Lid: tiled }), [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), p = named(model, "Lid"), full = covering(p.paint!, p.color);
  const bare = (await seen(bytes, "Lid")).filter((_, t) => [0, 1, 2].every(k => full[p.index[t * 3 + k]] === 0));
  assert.deepEqual([left.length, part(bytes, "Lid").look.textured, bare.length > 100, share(bare, isGreen)], [1, true, true, 1]);
});

test("a warning is about the parts that it names, by the names that the editor gives them", async () => {
  // Two objects of one name, and only the second one's picture is broken.
  const w = new GlbWriter(readGLB(pictured({ Box: GREEN, Lid: new Uint8Array([1, 2, 3, 4]) })));
  for (const n of w.json.nodes!) if (n.mesh !== undefined) n.name = "Wheel";
  const broken = loadModel(w.finish()).parts.find(p => p.mesh === part(crate, "Lid").mesh)!.name;
  assert.match((await painted(w.finish(), [{ op: "recolor", color: "#d02020" }])).left.join(), new RegExp(`^${broken}: its picture can't be read[^:]*$`));
  // One material for both, and only the box says nothing of its places on the picture.
  const one = new GlbWriter(readGLB(pictured({ Lid: GREEN }))), [box, lid] = ["Box", "Lid"].map(n => one.json.meshes![part(crate, n).mesh].primitives[0]);
  box.material = lid.material;
  delete box.attributes.TEXCOORD_0;
  const { bytes, left } = await painted(one.finish(), [{ op: "recolor", color: "#d02020" }]);
  assert.match(left.join(), /^Box: its places on the picture can't be read[^:]*$/);
  assert.equal(share(await seen(bytes, "Lid"), isRed), 1);
});

test("paint on a side of an object goes to its places on the picture, however that repeats and is shifted or turned", async () => {
  for (const [how, extra] of Object.entries({ plain: {}, clamped: { sampler: { wrapS: 33071, wrapT: 33071 } }, mirrored: { sampler: { wrapS: 33648, wrapT: 33648 } }, shifted: { extensions: { KHR_texture_transform: { offset: [0.3, -0.2], scale: [0.5, 0.5] } } }, turned: { extensions: { KHR_texture_transform: { rotation: Math.PI / 2, offset: [0.1, 0], scale: [0.5, 1] } } } })) {
    // Those that are mirrored are beside the picture, where that is to be seen.
    const whole = placed(pictured({ Lid: { bytes: GREEN, ...extra } }), (v, i) => side(v, i) + (how === "mirrored" ? 1 : 0)), { bytes, model, left } = await painted(whole, [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), p = named(model, "Lid"), full = covering(p.paint!, p.color), now = await seen(bytes, "Lid");
    // The triangles that the paint covers, those that it does not touch, and those between.
    const of = now.map((c, t) => ({ ...c, full: [0, 1, 2].reduce((s, k) => s + full[p.index[t * 3 + k]], 0) / 3 })), on = of.filter(c => c.full > 0.99), off = of.filter(c => c.full < 0.01);
    assert.ok(on.length && off.length, how);
    assert.deepEqual([share(on, isRed) > 0.9, share(off, isGreen) > 0.9], [true, true], `${how} ${share(on, isRed)} ${share(off, isGreen)}`);
    assert.deepEqual([left, pictures(bytes) - pictures(whole)], [[], 1], how);
    assert.deepEqual([pictureOf(bytes, "Lid").sampler, pictureOf(bytes, "Lid").info.extensions], [pictureOf(whole, "Lid").sampler, pictureOf(whole, "Lid").info.extensions], how);
  }
});

test("between the paint and a dark picture there is no light seam", async () => {
  const dark = pictured({ Lid: checks([60, 50, 45], [50, 42, 38]), Box: checks([60, 50, 45], [50, 42, 38]) }), { bytes, model } = await painted(dark, [{ op: "cover", with: "moss", amount: 0.5 }]);
  for (const name of ["Lid", "Box"]) {
    const p = named(model, name), all = covering(p.paint!, p.color), of = (await seen(bytes, name)).map(({ hex }, t) => ({ light: Math.max(...channels(hex)), full: [0, 1, 2].map(k => all[p.index[t * 3 + k]]) })), most = Math.max(...of.filter(c => c.full.every(v => v > 0.99)).map(c => c.light)), between = of.filter(c => c.full.some(v => v > 0.1 && v < 0.9));
    assert.ok(between.length > 10 && most > 100, `${between.length} ${most}`);
    for (const c of between) assert.ok(c.light <= most + 2, `${c.light} beside paint of ${most}`);
  }
});

test("where many places share one spot of a palette, the colours go on the corners", async () => {
  // Four colours, and every corner on the first.
  const palette = checks([40, 160, 60], [40, 160, 60], 16), source = placed(pictured({ Lid: palette }), () => 0.1);
  const { bytes, left } = await painted(source, [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), lid = part(bytes, "Lid"), now = await seen(bytes, "Lid");
  assert.deepEqual([left, lid.look.textured, !!lid.color], [[], false, true]);
  assert.ok(share(now, isRed) > 0 && share(now, isGreen) > 0 && now.every(({ hex }) => { const [r, g] = channels(hex); return Math.max(r, g) > 80; }), "red above, green below, and nothing black");
});

test("a part that shares its material with a painted one keeps its look, also where both use one spot of the picture", async () => {
  const w = new GlbWriter(readGLB(pictured({ Lid: GREEN }))), [lid, box] = ["Lid", "Box"].map(n => part(pictured({ Lid: GREEN }), n));
  w.json.meshes![box.mesh].primitives[box.primitive].material = lid.material;
  const { tinted, bytes, left } = await painted(w.finish(), [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]);
  assert.equal(part(tinted, "Lid").material, part(tinted, "Box").material);
  assert.deepEqual([share(await seen(bytes, "Lid"), isRed) > 0.2, share(await seen(bytes, "Box"), isGreen)], [true, 1]);
  // All six sides of the lid show the whole picture, so its red top and its green sides meet there.
  assert.match(left.join(), /^Lid: its picture repeats.* about \d+ % of it/);
  assert.ok(Buffer.from(pictureOf(bytes, "Box").bytes).equals(GREEN));
});

test("a part beside a painted one keeps its half of the atlas, its material and its vertex colours", async () => {
  const w = new GlbWriter(readGLB(placed(pictured({ Lid: GREEN }), (v, i, name) => i & 1 ? side(v, i) : (side(v, i) + (name === "Box" ? 1 : 0)) / 2))), [box, lid] = ["Box", "Lid"].map(n => w.json.meshes![part(crate, n).mesh].primitives[0]);
  box.material = lid.material;
  box.attributes.COLOR_0 = w.add(new Float32Array(24 * 4).fill(1), "VEC4", { target: 34962 });
  const { bytes } = await painted(w.finish(), [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), { json } = readGLB(bytes);
  assert.deepEqual([json.meshes![part(crate, "Box").mesh].primitives[0], json.materials![box.material!]], [box, w.json.materials![box.material!]]);
  assert.ok(share(await seen(bytes, "Lid"), isRed) > 0.2);
});

test("paint has its own colour also where all corners of a box are on the light or the dark frame of its picture", async () => {
  for (const [frame, inside] of [[255, 60], [20, 200]]) {
    const all = [inside, inside, inside], framed = checks(all, all, 64, ({ data }) => { for (let i = 0; i < 4096; i++) if (i < 64 || i >= 4032 || i % 64 === 0 || i % 64 === 63) data.fill(frame, i * 4, i * 4 + 3); });
    const { bytes } = await painted(pictured({ Lid: framed }), [{ op: "recolor", color: "#d02020", part: "Lid" }]);
    for (const { hex } of await seen(bytes, "Lid")) assert.ok(channels(hex).every((v, k) => Math.abs(v - [208, 32, 32][k]) < 8), `a frame of ${frame}: ${hex}`);
  }
});

test("paint is as light as it was asked for on bricks that repeat, whichever of their pixels are at round places", async () => {
  const bricks = checks([140, 80, 60], [140, 80, 60], 64, ({ data }) => { for (let i = 0; i < 4096; i++) if (i % 32 < 2 || (i >> 6) % 16 < 2) data.set([165, 155, 140], i * 4); }), light = ([r, g, b]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  for (const n of [1, 5, 10]) {
    const { bytes } = await painted(pictured({ Lid: { bytes: bricks, extensions: { KHR_texture_transform: { scale: [n, n] } } } }), [{ op: "recolor", color: "#d02020", part: "Lid" }]), data = await sharp(pictureOf(bytes, "Lid").bytes).removeAlpha().raw().toBuffer();
    let sum = 0;
    for (let i = 0; i < data.length; i += 3) sum += light(hexToLinear("#" + data.subarray(i, i + 3).toString("hex")));
    const now = sum / 4096 / light(hexToLinear("#d02020"));
    assert.ok(Math.abs(now - 1) < 0.05, `${n} times: ${now}`);
  }
});

test("dark beams between white plaster stay dark under the paint", async () => {
  const beams = checks([16, 16, 16], [16, 16, 16], 64, ({ data }) => { for (let i = 0; i < 4096; i++) if (i % 64 >= 24) data.fill(255, i * 4, i * 4 + 3); });
  // As dark beside the paint as #101010 is beside white. It was 68.
  assert.equal(await firstRed(pictured({ Lid: beams })), 18);
});

test("only what a material shows of its picture says how light the paint is", async () => {
  // Dark grey beside white.
  const red = (alphaMode: GltfMaterial["alphaMode"], alpha: number, factor = 1) => firstRed(material(pictured({ Lid: checks([60, 60, 60], [60, 60, 60], 64, ({ data }) => { for (let i = 0; i < 4096; i++) if (i % 64 >= 24) data.set([255, 255, 255, alpha], i * 4); }) }), m => {
    if (m.pbrMetallicRoughness?.baseColorTexture) { m.alphaMode = alphaMode; m.pbrMetallicRoughness.baseColorFactor![3] = factor; }
  }));
  assert.deepEqual([await red("MASK", 100), await red("MASK", 180, 0.6)], [208, 208], "the white is cut off");
  assert.equal(await red("OPAQUE", 0), await red("OPAQUE", 255), "the white is there, whatever its alpha is");
});

test("the light of an opaque copy does not darken a cutout on the same picture", async () => {
  const dark = [60, 60, 60], pic = checks(dark, dark, 64, ({ data }) => {
    for (let i = 0; i < 4096; i++) if (i % 64 >= 16) data.set([255, 255, 255, 0], i * 4);
  });
  const w = new GlbWriter(readGLB(pictured({ Box: pic }))), j = w.json, p = j.meshes![0].primitives[0];
  const mask = j.materials![p.material!];
  mask.alphaMode = "MASK";
  j.meshes![1].primitives[0] = { ...p, material: j.materials!.push({ ...mask, alphaMode: "OPAQUE" }) - 1 };
  j.nodes![1].translation = [2, 0, 0];
  const src = w.finish(), red = { op: "recolor", color: "#d02020" }, both = await painted(src, [red]);
  for (const part of ["Box", "Lid"]) {
    const alone = await painted(src, [{ ...red, part }]);
    assert.deepEqual(pictureOf(both.bytes, part).bytes, pictureOf(alone.bytes, part).bytes, part);
  }
});

test("paint is as light on a floor of 400 tiles as on a single one", async () => {
  const floor = (tiles: number) => { const uv = Array<number[]>(tiles).fill([0, 0, 1, 0, 0, 1, 1, 1, 0, 1, 1, 0]).flat(); return shaped(checks([255, 255, 255], [30, 30, 30], 16), uv.flatMap((v, i) => i & 1 ? [v, 0] : v + (i / 12 | 0)), uv); };
  const [one, many] = [await firstRed(floor(1)), await firstRed(floor(400))];
  assert.ok(Math.abs(one - many) < 5, `${one} and ${many}`);
});

test("paint is as light on a part that its node makes wide as on one that is wide itself", async () => {
  // A thin dark side and a wide white top.
  const table = (wide: number, node: number) => {
    const w = new GlbWriter(readGLB(shaped(checks([255, 255, 255], [60, 60, 60], 16), [0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, wide, 1, 0, 0], [0.1, 0.1, 0.4, 0.1, 0.1, 0.4, 0.6, 0.1, 0.9, 0.1, 0.6, 0.4])));
    w.json.nodes![part(crate, "Lid").node].scale = [1, 1, node];
    return firstRed(w.finish());
  };
  assert.equal(await table(1, 10), await table(10, 1));
});

test("paint on black has its own colour, also when only one spot of a palette is black", async () => {
  for (const dark of [0, 5, 17]) {
    const palette = checks([40, 160, 60], [230, 200, 60], 16, ({ data }) => { for (let i = 0; i < 256; i++) if (i < 128 && i % 16 < 8) data.fill(dark, i * 4, i * 4 + 3); });
    const { bytes } = await painted(placed(pictured({ Lid: palette }), () => 0.1), [{ op: "recolor", color: "#d02020", part: "Lid" }]);
    assert.deepEqual([...new Set((await seen(bytes, "Lid")).map(c => c.hex))], ["#d02020"], `a black of ${dark}`);
  }
});

test("what is clear in the picture stays clear, and never goes on the corners", async () => {
  const holes = checks([40, 160, 60], [25, 110, 40], 64, ({ data }) => { for (let i = 3; i < data.length / 2; i += 4) data[i] = 0; });
  const leaves = material(pictured({ Lid: holes }), m => { if (m.pbrMetallicRoughness?.baseColorTexture) m.alphaMode = "MASK"; }), { tinted, bytes } = await painted(leaves, [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]);
  assert.deepEqual([(await seen(bytes, "Lid")).map(c => c.clear), part(bytes, "Lid").look.textured], [(await seen(tinted, "Lid")).map(c => c.clear), true]);
});

test("a picture keeps its kind of file, and one that can't be read is named", async () => {
  const webp = new Uint8Array(await sharp(GREEN).webp({ lossless: true }).toBuffer()), jpeg = new Uint8Array(await sharp(GREEN).jpeg({ quality: 95 }).toBuffer());
  for (const [type, bytes] of [["image/webp", webp], ["image/jpeg", jpeg]] as const) {
    const { bytes: done } = await painted(dressed(crate, { Lid: { bytes, type } }), [{ op: "recolor", color: "#d02020", part: "Lid" }]), now = pictureOf(done, "Lid");
    assert.deepEqual([now.type, (await sharp(now.bytes).metadata()).format, share(await seen(done, "Lid"), isRed)], [type, type.slice(6), 1]);
  }
  // With another one beside it for programs that don't know WebP, those can still open the finished file.
  const w = new GlbWriter(readGLB(pictured({ Lid: GREEN })));
  w.json.textures![0].extensions = { EXT_texture_webp: { source: w.addPicture(webp, "image/webp") } };
  w.json.extensionsUsed = ["EXT_texture_webp"];
  const { bytes: both } = await painted(w.finish(), [{ op: "recolor", color: "#d02020", part: "Lid" }]);
  assert.deepEqual([pictureOf(both, "Lid").type, readGLB(both).json.textures!.at(-1)!.extensions, share(await seen(both, "Lid"), isRed)], ["image/png", undefined, 1]);
  const { tinted, bytes, left } = await painted(dressed(crate, { Lid: new Uint8Array([1, 2, 3, 4]) }), [{ op: "recolor", color: "#d02020", part: "Lid" }]);
  assert.match(left.join(), /^Lid: its picture can't be read\. .* tint/);
  assert.deepEqual([left.length, Buffer.from(bytes).equals(tinted)], [1, true]);
});

test("a file without paint on a picture comes out as it went in", async () => {
  const { tinted, bytes } = await painted(crate, [{ op: "recolor", color: "#d02020" }]);
  assert.equal(bytes, tinted);
  for (const file of [crate, dressed(crate, { Lid: GREEN })]) assert.equal((await painted(file, [])).bytes, file);
});

test("a finished file has nothing of the editor in it, also where the paint could only be a tint", async () => {
  const add = [{ op: "recolor", color: "#d02020", part: "Lid", where: "top" }, { op: "cover", with: "moss" }, { op: "scale", size: 1.2 }, { op: "finish", shine: 0.9 }];
  const lid = (change: (json: Gltf) => void) => { const w = new GlbWriter(readGLB(pictured({ Lid: GREEN }))); change(w.json); return w.finish(); };
  const elsewhere = lid(j => { j.images = [{ uri: "lid.png" }]; }), inText = lid(j => { j.images = [{ uri: "data:image/png;base64," + Buffer.from(GREEN).toString("base64") }]; }), packed = lid(j => { j.textures = [{ extensions: { KHR_texture_basisu: { source: 0 } } }]; });
  /** All names and notes in a file. */
  const words = (json: Gltf) => { const out = new Set<string>(); JSON.stringify(json, (key, value) => { if (key === "name" || key === "extras" || key === "generator") out.add(JSON.stringify(value)); return value; }); return out; };
  for (const [source, says] of [[crate, /^$/], [pictured({ Lid: GREEN, Box: GREEN }), /its picture repeats/], [placed(pictured({ Lid: GREEN }), side), /^$/], [dressed(crate, { Lid: new Uint8Array([1, 2, 3, 4]) }), /^Lid: its picture can't be read\. Other programs show/],
    [inText, /^Lid: its picture repeats/], [packed, /^Lid: its picture is compressed for graphics cards \(KTX2\)\. Other programs show/], [elsewhere, /^Lid: its picture is in a file of its own\. Other programs show/]] as const) {
    const { bytes, left } = await painted(source, add), { json } = readGLB(bytes), was = readGLB(source).json;
    assert.match(left.join(), says);
    assert.deepEqual([...new Set(attributes(bytes))].filter(a => !attributes(source).includes(a) && a !== "COLOR_0"), []);
    assert.deepEqual([json.asset, json.extras, json.extensionsUsed, json.nodes], [was.asset, was.extras, was.extensionsUsed, was.nodes]);
    assert.deepEqual([...words(json)].filter(v => !words(was).has(v)), []);
  }
});
