// The editor's paint in a file for other programs: they show the same colours, without knowing the editor's own attribute.
import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { GlbWriter, readGLB, type GltfMaterial } from "../asset/glb.ts";
import { PAINT, covering, hexToLinear, linearToHex, loadModel, saveModel, type Part } from "../asset/model.ts";
import { pictureIn, sameBytes, type Picture } from "../asset/pictures.ts";
import { applyPlan, evaluate, type Plan } from "../asset/plan.ts";
import { plainColours } from "../tool/colours.ts";
import { bytesOf, checks, dressed, partsOf } from "./samples.ts";

const crate = bytesOf("crate"), GREEN = checks([40, 160, 60], [25, 110, 40]);
const painted = (bytes: Uint8Array, add: Plan["add"]) => { const source = loadModel(bytes), m = evaluate(source, applyPlan([], { add }, partsOf(source))).model; return saveModel(bytes, source, m); };
const material = (bytes: Uint8Array, change: (m: GltfMaterial) => void) => { const w = new GlbWriter(readGLB(bytes)); w.json.materials!.forEach(change); return w.finish(); };
/** The picture is all the colour that there is. */
const pictured = (paint: Parameters<typeof dressed>[1]) => material(dressed(crate, paint), m => { if (m.pbrMetallicRoughness?.baseColorTexture) m.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1]; });
const part = (bytes: Uint8Array, name: string) => loadModel(bytes).parts.find(p => p.name === name)!;
const attributes = (bytes: Uint8Array) => readGLB(bytes).json.meshes!.flatMap(m => m.primitives.flatMap(p => Object.keys(p.attributes)));

/** The colours of a part in the middle of its triangles, as any program works them out: colour times picture. */
async function seen(bytes: Uint8Array, name: string): Promise<{ hex: string; clear: number }[]> {
  const p = part(bytes, name), picture = pictureIn(readGLB(bytes), p.material, "color") as Picture | undefined, uv = p.rest.find(r => r.name === "TEXCOORD_0")!.array, out = [];
  const image = picture && await sharp(picture.bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true }), { wrapS = 10497 } = picture?.sampler ?? {}, { offset = [0, 0], scale = [1, 1] } = picture?.info.extensions?.KHR_texture_transform ?? {};
  for (let t = 0; t < p.index.length; t += 3) {
    const mid = (a: Float32Array, size: number, k: number) => (a[p.index[t] * size + k] + a[p.index[t + 1] * size + k] + a[p.index[t + 2] * size + k]) / 3, of = [255, 255, 255, 255];
    if (image) {
      const { data, info: { width: n } } = image, [x, y] = [0, 1].map(k => { const v = Math.floor((mid(uv, 2, k) * scale[k] + offset[k]) * n), at = (v % n + n) % n; return wrapS === 33071 ? Math.min(n - 1, Math.max(0, v)) : wrapS === 33648 && Math.floor(v / n) & 1 ? n - 1 - at : at; });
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
  const file = painted(pictured({ Lid: { color: GREEN }, Box: { color: GREEN } }), [{ op: "recolor", color: "#d02020", part: "Lid" }]), { bytes, left } = await plainColours(file);
  assert.ok(attributes(file).includes(PAINT));
  assert.equal(share(await seen(file, "Lid"), isRed), 0, "it was nearly black");
  const now = await seen(bytes, "Lid");
  assert.deepEqual([left, share(now, isRed), attributes(bytes).includes(PAINT), part(bytes, "Lid").color], [[], 1, false, undefined]);
  // The picture still has its light and its dark checks.
  const { channels: [r] } = await sharp((pictureIn(readGLB(bytes), part(bytes, "Lid").material, "color") as Picture).bytes).stats();
  assert.ok(r.max > r.min * 1.15, `${r.min} to ${r.max}`);
  // The other part has the picture that it had.
  assert.ok(sameBytes((pictureIn(readGLB(bytes), part(bytes, "Box").material, "color") as Picture).bytes, GREEN));
  assert.equal(share(await seen(bytes, "Box"), isGreen), 1);
});

test("paint on a side of an object goes to its places on the picture, however that repeats and is shifted", async () => {
  for (const [how, extra] of Object.entries({ plain: {}, clamped: { sampler: { wrapS: 33071, wrapT: 33071 } }, mirrored: { sampler: { wrapS: 33648, wrapT: 33648 } }, shifted: { extensions: { KHR_texture_transform: { offset: [0.3, -0.2], scale: [0.5, 0.5] } } } })) {
    const whole = pictured({ Lid: { color: { bytes: GREEN, ...extra } } }), file = painted(whole, [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), p = part(file, "Lid"), full = covering(p.paint!, p.color), { bytes } = await plainColours(file), now = await seen(bytes, "Lid");
    // The triangles that the paint covers, those that it does not touch, and those between.
    const of = now.map((c, t) => ({ ...c, full: [0, 1, 2].reduce((s, k) => s + full[p.index[t * 3 + k]], 0) / 3 })), on = of.filter(c => c.full > 0.99), off = of.filter(c => c.full < 0.01);
    assert.ok(on.length && off.length, how);
    assert.deepEqual([attributes(bytes).includes(PAINT), share(on, isRed) > 0.9, share(off, isGreen) > 0.9], [false, true, true], `${how} ${share(on, isRed)} ${share(off, isGreen)}`);
  }
});

test("between the paint and a dark picture there is no light seam", async () => {
  const dark = pictured({ Lid: { color: checks([60, 50, 45], [50, 42, 38]) }, Box: { color: checks([60, 50, 45], [50, 42, 38]) } }), file = painted(dark, [{ op: "cover", with: "moss", amount: 0.5 }]), { bytes } = await plainColours(file);
  for (const name of ["Lid", "Box"]) {
    const p = part(file, name), all = covering(p.paint!, p.color), of = (await seen(bytes, name)).map(({ hex }, t) => ({ light: Math.max(...channels(hex)), full: [0, 1, 2].map(k => all[p.index[t * 3 + k]]) })), most = Math.max(...of.filter(c => c.full.every(v => v > 0.99)).map(c => c.light)), between = of.filter(c => c.full.some(v => v > 0.1 && v < 0.9));
    assert.ok(between.length > 10 && most > 100, `${between.length} ${most}`);
    for (const c of between) assert.ok(c.light <= most + 2, `${c.light} beside paint of ${most}`);
  }
});

test("where many places share one spot of a palette, the colours go on the corners", async () => {
  // Four colours, and every corner on the first.
  const palette = checks([40, 160, 60], [40, 160, 60], 16), flat = (p: Part) => p.rest.map(r => r.name === "TEXCOORD_0" ? { ...r, array: r.array.map(() => 0.1) } : r);
  const base = pictured({ Lid: { color: palette } }), own = loadModel(base), source = saveModel(base, own, { ...own, parts: own.parts.map(p => p.name === "Lid" ? { ...p, rest: flat(p) } : p) });
  const file = painted(source, [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), { bytes, left } = await plainColours(file), lid = part(bytes, "Lid"), now = await seen(bytes, "Lid");
  assert.deepEqual([left, lid.look.textured, !!lid.color, attributes(bytes).includes(PAINT)], [[], false, true, false]);
  assert.ok(share(now, isRed) > 0 && share(now, isGreen) > 0 && now.every(({ hex }) => { const [r, g] = channels(hex); return Math.max(r, g) > 80; }), "red above, green below, and nothing black");
});

test("a part that shares its material with a painted one keeps its look, also where both use one spot of the picture", async () => {
  const w = new GlbWriter(readGLB(pictured({ Lid: { color: GREEN } }))), [lid, box] = ["Lid", "Box"].map(n => part(pictured({ Lid: { color: GREEN } }), n));
  w.json.meshes![box.mesh].primitives[box.primitive].material = lid.material;
  const file = painted(w.finish(), [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), { bytes, left } = await plainColours(file);
  assert.equal(part(file, "Lid").material, part(file, "Box").material);
  assert.deepEqual([share(await seen(bytes, "Lid"), isRed) > 0.2, share(await seen(bytes, "Box"), isGreen)], [true, 1]);
  // All six sides of the lid show the whole picture, so its red top and its green sides meet there.
  assert.match(left.join(), /^Lid: its picture repeats.* about \d+ % of it/);
  assert.ok(sameBytes((pictureIn(readGLB(bytes), part(bytes, "Box").material, "color") as Picture).bytes, GREEN));
});

test("what is clear in the picture stays clear, and never goes on the corners", async () => {
  const holes = checks([40, 160, 60], [25, 110, 40], 64, ({ data }) => { for (let i = 3; i < data.length / 2; i += 4) data[i] = 0; });
  const leaves = material(pictured({ Lid: { color: holes } }), m => { if (m.pbrMetallicRoughness?.baseColorTexture) m.alphaMode = "MASK"; }), file = painted(leaves, [{ op: "recolor", color: "#d02020", where: "top", part: "Lid" }]), { bytes } = await plainColours(file);
  assert.deepEqual([(await seen(bytes, "Lid")).map(c => c.clear), part(bytes, "Lid").look.textured], [(await seen(file, "Lid")).map(c => c.clear), true]);
});

test("a picture keeps its kind of file, and one that can't be read is named", async () => {
  const webp = new Uint8Array(await sharp(GREEN).webp({ lossless: true }).toBuffer()), jpeg = new Uint8Array(await sharp(GREEN).jpeg({ quality: 95 }).toBuffer());
  for (const [type, bytes] of [["image/webp", webp], ["image/jpeg", jpeg]] as const) {
    const done = (await plainColours(painted(dressed(crate, { Lid: { color: { bytes, type } } }), [{ op: "recolor", color: "#d02020", part: "Lid" }]))).bytes, now = pictureIn(readGLB(done), part(done, "Lid").material, "color") as Picture;
    assert.deepEqual([now.type, (await sharp(now.bytes).metadata()).format, share(await seen(done, "Lid"), isRed)], [type, type.slice(6), 1]);
  }
  const broken = painted(dressed(crate, { Lid: { color: new Uint8Array([1, 2, 3, 4]) } }), [{ op: "recolor", color: "#d02020", part: "Lid" }]), { bytes, left } = await plainColours(broken);
  assert.match(left.join(), /^Lid: its picture can't be read\. .* tint/);
  assert.deepEqual([left.length, sameBytes(bytes, broken)], [1, true]);
});

test("a file without paint on a picture comes out as it went in", async () => {
  for (const bytes of [crate, dressed(crate, { Lid: { color: GREEN } }), painted(crate, [{ op: "recolor", color: "#d02020" }])]) assert.ok(sameBytes((await plainColours(bytes)).bytes, bytes));
});
