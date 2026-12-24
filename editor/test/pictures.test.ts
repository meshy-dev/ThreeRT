// Pictures that another program has changed: which ones are new, where they are kept, and what an export has of them.
import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { GlbWriter, readGLB, type TextureInfo } from "../asset/glb.ts";
import { loadModel, saveModel, type Model, type Part } from "../asset/model.ts";
import { addParts, partsIn } from "../asset/parts.ts";
import { allPictures, pictureAt, pictureIn, sameBytes, slots, type Picture, type Slot } from "../asset/pictures.ts";
import { applyPlan, evaluate, withParts, type Plan } from "../asset/plan.ts";
import { takeParts } from "../asset/take.ts";
import { likeness } from "../tool/likeness.ts";
import { bytesOf, elsewhere, partsOf, roofed } from "./samples.ts";

const { PNG }: any = await import("pngjs" as string);

const crate = bytesOf("crate"), part = (m: Model, name: string) => m.parts.find(p => p.name === name)!;
/** Checks of two colours, 64 pixels wide. */
function checks(a: number[], b: number[], size = 64, edit = (_: { data: Uint8Array }) => {}): Uint8Array {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < size * size; i++) png.data.set([...((i >> 3) + (i / size >> 3) & 1 ? a : b), 255], i * 4);
  edit(png);
  return new Uint8Array(PNG.sync.write(png));
}
const red = checks([220, 30, 30], [120, 10, 10]), blue = checks([30, 60, 220], [10, 20, 120]), bumps = checks([128, 128, 255], [148, 128, 240]);
type Paint = Partial<Record<Slot, Uint8Array | ({ bytes: Uint8Array; type?: string; sampler?: Record<string, number> } & Partial<TextureInfo>)>>;
/** The same file with pictures on the materials of some parts, each of which gets a material of its own. */
function dressed(bytes: Uint8Array, paint: Record<string, Paint>): Uint8Array {
  const model = loadModel(bytes), w = new GlbWriter(readGLB(bytes)), { json } = w;
  for (const [name, pictures] of Object.entries(paint)) {
    const p = part(model, name), m = structuredClone(json.materials?.[p.material] ?? {}), pbr = m.pbrMetallicRoughness ??= {};
    for (const [slot, given] of Object.entries(pictures) as [Slot, Paint[Slot]][]) {
      const { bytes, type = "image/png", sampler, ...info } = given instanceof Uint8Array ? { bytes: given } : given!, source = w.addPicture(bytes, type);
      const index = (json.textures ??= []).push({ source, ...(sampler ? { sampler: (json.samplers ??= []).push(sampler) - 1 } : {}) }) - 1, use = { index, ...info };
      if (slot === "color") pbr.baseColorTexture = use; else if (slot === "shine") pbr.metallicRoughnessTexture = use; else m[({ bumps: "normalTexture", shade: "occlusionTexture", glow: "emissiveTexture" } as const)[slot]] = use;
    }
    json.meshes![p.mesh].primitives[p.primitive].material = json.materials!.push(m) - 1;
  }
  return w.finish();
}
/** The crate without places on a picture, as a game has it that needs none. */
const plain = elsewhere(crate, () => ({ rest: [] })), wooden = dressed(crate, { Box: { color: red }, Lid: { color: red } });
let names = 0;
function taken(bytes: Uint8Array, back: Uint8Array, { only, same, add, before = [] }: { only?: string; same?: (a: Uint8Array, b: Uint8Array) => boolean; add?: Plan["add"]; before?: ReturnType<typeof applyPlan> } = {}) {
  const source = loadModel(bytes), first = add ? applyPlan(before, { add }, partsOf(source)) : before, now = evaluate(source, first).model, found = takeParts({ bytes, model: source }, now, back, only, same), name = "pictures" + names++;
  addParts(name, found.file);
  const steps = found.changed.length ? withParts(first, name, {}) : first, { model, warnings } = evaluate(source, steps);
  return { source, found, name, steps, model, warnings, saved: () => saveModel(bytes, source, model) };
}
const has = (p: Part, slot: Slot) => { const from = p.look.pictures?.[slot]; return typeof from === "string" ? pictureAt(from, slot) : from; };
/** The pictures of a part in a file. */
const inFile = (bytes: Uint8Array, name: string) => { const glb = readGLB(bytes), p = part(loadModel(bytes), name); return Object.fromEntries(slots.flatMap(s => { const found = pictureIn(glb, p.material, s); return found ? [[s, found as Picture]] : []; })) as Partial<Record<Slot, Picture>>; };

test("a new picture is taken over alone, and the shape stays the asset's own", () => {
  const { found, model, source, saved, steps } = taken(wooden, dressed(wooden, { Lid: { color: blue } })), lid = part(model, "Lid");
  assert.deepEqual([found.changed, found.warnings, found.whole], [["Lid"], [], true]);
  assert.deepEqual([lid.position === part(source, "Lid").position, part(model, "Box") === part(source, "Box")], [true, true]);
  assert.ok(sameBytes((has(lid, "color") as Picture).bytes, blue));
  assert.deepEqual(Object.keys(lid.look.pictures!), ["color"]);
  // The export has the new one on the lid and the old one on the box.
  const file = saved();
  assert.deepEqual([sameBytes(inFile(file, "Lid").color!.bytes, blue), sameBytes(inFile(file, "Box").color!.bytes, red)], [true, true]);
  // It goes out and comes back as it is.
  assert.deepEqual(taken(wooden, file, { before: steps }).found.changed, []);
  assert.deepEqual(taken(wooden, wooden, {}).found.changed, []);
  // Without the step, the old one is there again.
  assert.equal(evaluate(source, []).model.parts.every(p => !p.look.pictures), true);
});

test("the first picture on a part brings the places for it along", () => {
  const { found, model, saved } = taken(plain, dressed(crate, { Lid: { color: blue, bumps: { bytes: bumps, scale: 0.5 }, shine: red } })), lid = part(model, "Lid"), uv = part(loadModel(crate), "Lid").rest[0].array;
  assert.deepEqual([found.changed, found.warnings], [["Lid"], []]);
  assert.deepEqual([lid.rest.map(r => r.name), lid.look.textured, lid.look.shineTextured], [["TEXCOORD_0"], true, true]);
  assert.equal((has(lid, "bumps") as Picture).info.scale, 0.5);
  const file = saved(), again = part(loadModel(file), "Lid"), corners = (p: Part, list: Float32Array) => Array.from(p.index, v => [...p.position.subarray(v * 3, v * 3 + 3), ...list.subarray(v * 2, v * 2 + 2)].map(n => n.toFixed(4)).join()).sort();
  assert.deepEqual(corners(again, again.rest[0].array), corners(part(loadModel(crate), "Lid"), uv));
  assert.deepEqual(Object.keys(inFile(file, "Lid")), ["color", "shine", "bumps"]);
  assert.deepEqual(Object.keys(inFile(file, "Box")), []);
  // Later steps have the places too, also on what they add.
  const { model: rough } = evaluate(loadModel(plain), applyPlan(withParts([], [...partsIn("pictures" + (names - 1))].length ? "pictures" + (names - 1) : "", {}), { add: [{ op: "roughen", part: "Lid" }] }, ["Box", "Lid"]));
  const r = part(rough, "Lid");
  assert.equal(r.rest[0].array.length / 2, r.position.length / 3);
});

test("a picture that was only written anew is no change", async () => {
  const jpeg = new Uint8Array(await sharp(red).jpeg({ quality: 90 }).toBuffer()), tighter = new Uint8Array(await sharp(red).png({ compressionLevel: 9, palette: true }).toBuffer()), spot = checks([220, 30, 30], [120, 10, 10], 64, png => { for (const i of [0, 1, 64, 65]) png.data.set([255, 255, 255], (i + 20 * 64 + 20) * 4); });
  const back = (bytes: Uint8Array, type: string) => dressed(crate, { Box: { color: { bytes, type } }, Lid: { color: { bytes, type } } });
  for (const [file, changed] of [[back(jpeg, "image/jpeg"), []], [back(tighter, "image/png"), []], [back(spot, "image/png"), ["Box", "Lid"]]] as [Uint8Array, string[]][]) {
    const same = await likeness(allPictures(wooden), allPictures(file));
    assert.deepEqual(taken(wooden, file, { same }).found.changed.sort(), changed);
  }
  // What can't be read is only the same byte by byte.
  const same = await likeness([red], [Uint8Array.of(1, 2, 3)]);
  assert.deepEqual([same(red, Uint8Array.of(1, 2, 3)), same(red, red.slice())], [false, true]);
});

test("a file without the pictures leaves the asset's on, and one with other pictures has them all", () => {
  const rich = dressed(crate, { Box: { color: red }, Lid: { color: red, bumps } }), bare = elsewhere(crate, p => ({ ...(p.name === "Lid" ? roofed(p) : {}), look: { ...p.look, color: [0.5, 0.1, 0.1] } }));
  const none = taken(rich, bare), lid = part(none.model, "Lid");
  assert.deepEqual([none.found.changed, lid.look], [["Lid"], part(none.source, "Lid").look], "its average colour is not taken for a new one");
  assert.match(none.found.warnings.join(), /lacks pictures that .*Lid.* has in the asset\. Those stay/);
  assert.equal(none.found.whole, false);
  // New places on a new picture: the old bumps would be anywhere on it.
  const { model, saved } = taken(rich, dressed(crate, { Box: { color: red }, Lid: { color: blue } }));
  assert.equal(has(part(model, "Lid"), "bumps"), null);
  assert.deepEqual(Object.keys(inFile(saved(), "Lid")), ["color"]);
  // Without places in the file it can't be shown.
  const lost = taken(plain, dressed(plain, { Lid: { color: blue } }));
  assert.deepEqual([lost.found.changed, lost.found.warnings.length], [[], 1]);
  assert.match(lost.found.warnings[0], /^The picture for Lid's colour has no texture coordinates/);
});

test("pictures of a kind that can't be read are said, and stay", () => {
  const w = new GlbWriter(readGLB(wooden));
  w.json.textures = w.json.textures!.map(() => ({ extensions: { KHR_texture_basisu: { source: 0 } } }));
  const { found } = taken(wooden, w.finish());
  assert.deepEqual(found.changed, []);
  assert.match(found.warnings[0], /^The picture for Box's colour is compressed for graphics cards/);
  const apart = new GlbWriter(readGLB(wooden));
  apart.json.images = [{ uri: "red.png" }, { uri: "red.png" }];
  assert.match(taken(wooden, apart.finish()).found.warnings[0], /is in a file of its own/);
  const inline = new GlbWriter(readGLB(wooden));
  inline.json.images = [red, blue].map(b => ({ uri: "data:image/png;base64," + Buffer.from(b).toString("base64") }));
  assert.deepEqual(taken(wooden, inline.finish()).found.changed.length, 1);
});

test("a file holds each picture once, with how it repeats, shifts and is made smaller", () => {
  const sampler = { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33648 }, shift = { KHR_texture_transform: { offset: [0.25, 0], scale: [2, 2], rotation: 0.3 } };
  const paint = { color: { bytes: blue, sampler, extensions: shift }, glow: { bytes: blue, sampler } }, { found, model, saved } = taken(wooden, dressed(wooden, { Box: paint, Lid: paint }));
  const { json } = readGLB(found.file);
  assert.deepEqual([found.changed.sort(), json.images!.length, json.textures!.length], [["Box", "Lid"], 1, 1]);
  const { info, sampler: how } = has(part(model, "Lid"), "color") as Picture;
  assert.deepEqual([how, info.extensions], [sampler, shift]);
  const glb = readGLB(saved()), lid = inFile(saved(), "Lid");
  assert.deepEqual([lid.color!.sampler, lid.color!.info.extensions, lid.glow!.info.extensions], [sampler, shift, undefined]);
  assert.ok(glb.json.extensionsUsed!.includes("KHR_texture_transform")); assert.equal(glb.json.images!.length, 3, "the asset has its red one twice");
});

test("paint over a picture stays a slider when the picture under it is another one", () => {
  const { model, steps, source } = taken(wooden, dressed(wooden, { Lid: { color: blue } }), { add: [{ op: "recolor", color: "#20c040", part: "Lid", where: "top" }] }), lid = part(model, "Lid");
  assert.ok(lid.color && lid.fade && sameBytes((has(lid, "color") as Picture).bytes, blue));
  const off = part(evaluate(source, steps.map((s, i) => i ? s : { ...s, values: { ...s.values, amount: 0 } })).model, "Lid");
  assert.ok(!off.color || off.color.every(v => Math.abs(v - 1) < 1e-6));
  assert.ok(sameBytes((has(off, "color") as Picture).bytes, blue));
});
