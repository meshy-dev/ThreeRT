// The parts of the live editor that sit between the game and three.js, on real three.js objects but without a renderer:
// which mesh belongs to which asset, what an edit puts on it, and what a paused picture repeats.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { GlbWriter, readGLB } from "../asset/glb.ts";
import { loadModel, saveModel } from "../asset/model.ts";
import { addParts } from "../asset/parts.ts";
import { takeParts } from "../asset/take.ts";
import { applyPlan, evaluate, withParts, type Plan, type Step } from "../asset/plan.ts";
import { bytesOf, checks, dressed, elsewhere, roofed, run } from "./samples.ts";

// The game's side is written for a browser, and its types are checked there (editor/tsconfig.json).
Object.assign(globalThis, { self: globalThis, location: { href: "http://game/index.html" }, requestAnimationFrame: () => 0 });
const load = (name: string): Promise<any> => import(name);
const [{ Tracker, within }, { Swapper, fitAffine }, { Stage }, { Clock, reachWorkers }, { Picker }, { Colliders }] = await Promise.all(["track", "swap", "stage", "clock", "pick", "physics"].map(n => load(`../game/${n}.ts`)));
const { fromBase64, saveMesh, toBase64 } = await load("../game/made.ts"), { compileNodeMaterial } = await load("../../packages/three/src/tsl.ts"), { resolver } = await load("../../packages/three/src/hybrid/scene/attributes.ts"), THREE = await load("three/webgpu"), { GLTFLoader } = await load("three/addons/loaders/GLTFLoader.js"), { mergeVertices } = await load("three/addons/utils/BufferGeometryUtils.js"), rapier = await load("@dimforge/rapier3d-compat");

const tracker = new Tracker(), swapper = new Swapper(tracker);
tracker.install(Tracker.listen());
tracker.onLoaded = (m: any) => swapper.prepare(m);
let copies: any[] = [], saved: Step[] | undefined;
tracker.onCopy = (c: any) => { copies.push(c); if (saved) swapper.waiting.add(c); };

const parse = (bytes: Uint8Array | string, loader = new GLTFLoader()): Promise<any> => new Promise((done, fail) => loader.parse(typeof bytes === "string" ? bytes : bytes.slice().buffer, "", done, fail));
/** A game's scene with a freshly loaded file. `edits`: what an earlier session has left. */
async function game(name: string, edits?: Step[], bytes: Uint8Array = bytesOf(name)) {
  copies = []; saved = edits; tracker.assets.clear(); swapper.shown.clear(); swapper.unfit.clear();
  const gltf = await parse(bytes, Object.assign(new GLTFLoader(), { liveEditURL: `http://game/assets/${name}.glb` })), scene = new THREE.Scene();
  return { gltf, scene, root: gltf.scene, mesh: gltf.scene.getObjectByProperty("isMesh", true) };
}
/** The game's time, which goes on with every frame. */
let time = 0;
/** What happens around a frame with one picture in it. `seen`: what is on screen meanwhile. */
function draw(scene: any, steps = saved ?? [], seen = () => {}) { begin(steps); picture(scene, steps, seen); }
function begin(steps = saved ?? []) { for (const a of swapper.restless(time += 16)) show(a, steps); }
function picture(scene: any, steps = saved ?? [], seen = () => {}) {
  tracker.settle(scene);
  const assets = swapper.disturbed();
  for (const c of swapper.waiting) if ([...c.meshes.values()].some((r: any) => within(r.deref(), scene))) { swapper.waiting.delete(c); assets.add(c.asset); }
  for (const a of assets) try { show(a, steps, true); } catch (e) { assert.match(String(e), /reshaped/); }
  swapper.wear();
  try { seen(); } finally { swapper.undress(); }
}
/** The colour a mesh is drawn with. */
const color = (mesh: any): string => swapper.materialOf(mesh).color.getHexString();
const show = (asset: any, steps: Step[], drawing = false) => tracker.silently(() => { const c = swapper.prepareChange(asset, steps); c.show(drawing); return c; });
const plan = (add: Plan["add"], on?: string[]) => applyPlan([], { add }, ["Rock", "Box", "Lid"], on ? { on } : {});
const top = (mesh: any) => { mesh.updateWorldMatrix(true, false); return new THREE.Box3().setFromObject(mesh, true).max.y; };
const near = (a: number, b: number, what: string, by = 1e-3) => assert.ok(Math.abs(a - b) < by, `${what}: ${a}, not ${b}`);
const TALL = plan([{ op: "scale", height: 2 }]);
let files = 0;
/** The step for a file that another program has made of an asset. */
function replaced(bytes: Uint8Array, back: Uint8Array, on?: string[]) {
  const name = "file" + files++, model = loadModel(bytes);
  addParts(name, takeParts({ bytes, model }, model, back).file);
  return withParts([], name, { on });
}

test("meshes cloned one by one, and by copy(), become copies that show the edit", async () => {
  const { scene, mesh } = await game("rock", TALL), high = top(mesh);
  const rocks = [mesh, mesh.clone(), new THREE.Mesh().copy(mesh)];
  scene.add(...rocks);
  draw(scene);
  assert.deepEqual(copies.map(c => c.id), ["rock#1", "rock#2", "rock#3"]);
  for (const r of rocks) near(top(r), high * 2, "a rock's top");
  const one = plan([{ op: "scale", height: 2 }], ["rock#1"]);
  show(copies[0].asset, one);
  assert.deepEqual(rocks.map(r => Math.round(top(r) / high)), [2, 1, 1]);
  // Cloned from an edited one, while the game runs.
  saved = one;
  const late = mesh.clone();
  scene.add(late);
  draw(scene);
  near(top(late), high, "a new copy without edits of its own");
  const group = new THREE.Group().add(mesh.clone(), late.clone()), more = new THREE.Group().copy(group);
  scene.add(more);
  assert.equal(copies.length, 8);
});

test("meshes built from an edited geometry are copies, and undo reaches them", async () => {
  const { scene, mesh } = await game("rock", TALL), high = top(mesh);
  const built = [0, 1, 2].map(() => new THREE.Mesh(mesh.geometry, mesh.material));
  scene.add(...built);
  draw(scene);
  built.push(new THREE.Mesh(built[0].geometry, mesh.material), new THREE.Mesh(built[0].geometry.clone(), mesh.material.clone()));
  scene.add(built[3], built[4]);
  draw(scene);
  for (const b of built) near(top(b), high * 2, "with the edit");
  // Many slider positions later, nothing still in use has been freed.
  const { asset } = copies[0];
  const worn = new Set();
  for (let i = 0; i < 40; i++) { show(asset, plan([{ op: "scale", height: 1 + i / 20 }, { op: "finish", shine: i / 40 }], ["rock#2"])); draw(scene, [], () => worn.add(built[1].material)); swapper.tidy(); }
  assert.equal(worn.size, 1, "one material for a whole drag");
  show(asset, []);
  for (const b of built) { near(top(b), high, "after undo"); assert.ok(b.geometry.index.count > 0); }
});

test("saved edits go on after the game's own set-up", async () => {
  const blue = plan([{ op: "recolor", color: "#3050d0" }, { op: "scale", height: 2 }]);
  const { scene, mesh, root } = await game("rock", blue), high = top(mesh);
  mesh.material.color.set("#c08040");
  mesh.geometry.scale(2, 2, 2);
  scene.add(root);
  draw(scene);
  assert.deepEqual([color(mesh), mesh.material.color.getHexString()], ["3050d0", "c08040"], "the game's own material is left alone");
  near(top(mesh), high * 4, "edited and enlarged");
  show(copies[0].asset, []);
  assert.equal(color(mesh), "c08040");
  near(top(mesh), high * 2, "only enlarged");
});

test("a copy the game has broken stays as it is, and does not keep the others from changing", async () => {
  const { scene, root } = await game("crate"), second = root.clone(), box = (r: any) => r.getObjectByName("Box");
  scene.add(root, second);
  box(second).geometry = new THREE.TetrahedronGeometry(1);
  const { asset } = copies[0], change = show(asset, plan([{ op: "recolor", color: "#ff0000", part: "Box" }]));
  assert.match(change.notes.join(), /One copy stays as it is/);
  assert.equal(box(second).geometry.type, "TetrahedronGeometry");
  box(root).geometry = new THREE.TetrahedronGeometry(1);
  assert.throws(() => show(asset, plan([{ op: "recolor", color: "#00ff00", part: "Box" }])), /reshaped/);
});

test("one loader can load a .gltf after a .glb", async () => {
  const loader = new GLTFLoader();
  await parse(bytesOf("rock"), loader);
  const other = await parse(JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [] }], scene: 0 }), loader);
  assert.ok(other.scene);
});

test("the game's materials stay its own: shared, faded, flashed, replaced and copied", async () => {
  const { scene, root, mesh } = await game("rock"), own = mesh.material, was = color(mesh), { asset } = copies[0], other = mesh.clone();
  scene.add(root, other);
  draw(scene);
  saved = plan([{ op: "recolor", color: "#ff0000" }], ["rock#1"]);
  show(asset, saved);
  const ball = new THREE.Mesh(new THREE.SphereGeometry(), own);
  scene.add(ball);
  const seen = () => { let out: string[] = []; draw(scene, saved, () => { out = [mesh, other, ball].map(m => m.material.color.getHexString()); }); return out; }, frames = (n: number) => { let last: string[] = []; for (let i = 0; i < n; i++) last = seen(); return last; };
  assert.deepEqual(seen(), ["ff0000", was, was]);
  assert.deepEqual([mesh.material, color(ball)], [own, was], "between two pictures the game finds its own material");
  // What the game does to its material reaches the edited rock, and a blink that compares materials works.
  own.opacity = 0.5; own.emissive.set("#00ff00"); own.emissiveIntensity = 7;
  draw(scene, saved, () => assert.deepEqual([mesh.material.opacity, mesh.material.emissive.getHexString(), mesh.material.emissiveIntensity], [0.5, "00ff00", 7]));
  // Hit flashes, by colour and by a material that others flash with too, show as they are, however many there are.
  const flash = new THREE.MeshBasicMaterial({ color: "#ffffff" });
  for (let hit = 0; hit < 30; hit++) {
    own.color.set("#ffffff"); assert.deepEqual(frames(5), ["ffffff", "ffffff", "ffffff"]);
    own.color.set("#" + was); assert.deepEqual(frames(3), ["ff0000", was, was]);
    mesh.material = other.material = flash; assert.deepEqual(frames(5), ["ffffff", "ffffff", was]);
    mesh.material = other.material = own; assert.deepEqual(frames(3), ["ff0000", was, was]);
  }
  // A new copy that turns up in the middle of a flash does not make the flash the rock's look.
  own.color.set("#ffffff"); frames(2);
  scene.add(other.clone());
  assert.equal(frames(2)[0], "ffffff");
  own.color.set("#" + was);
  assert.equal(seen()[0], "ff0000");
  // Made from what the game sees, so without the edit.
  assert.deepEqual([own.clone().color.getHexString(), new THREE.MeshToonMaterial({ color: mesh.material.color }).color.getHexString()], [was, was]);
  // What the game leaves on gets the edit. Undo gives back the game's latest look, not the one at the edit.
  mesh.material = new THREE.MeshStandardMaterial({ color: "#00ff00", metalness: 0.5 });
  assert.equal(frames(3)[0], "00ff00");
  assert.equal(frames(40)[0], "ff0000");
  assert.equal(swapper.materialOf(mesh).metalness, 0.5);
  mesh.material.color.set("#0000ff");
  show(asset, []);
  assert.deepEqual([color(mesh), color(other)], ["0000ff", was]);
});

test("paint shows its colour on a picture and on coloured instances, whose hues give way to it", async () => {
  const { scene, root, mesh } = await game("rock"), g = mesh.geometry, count = g.attributes.position.count, BLUE = plan([{ op: "recolor", color: "#0000ff" }]);
  // Dark red leather, and a small light corner that no point of the rock is on.
  const map = new THREE.DataTexture(new Uint8Array([...Array(15).fill([128, 0, 0, 255]).flat(), 255, 255, 255, 255]), 4, 4);
  map.colorSpace = THREE.SRGBColorSpace;
  g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2).fill(0.1), 2));
  mesh.material.map = map;
  const own = mesh.material, trees = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 2), plain = new THREE.Mesh(new THREE.SphereGeometry(), new THREE.MeshStandardMaterial());
  for (const i of [0, 1]) { trees.setMatrixAt(i, new THREE.Matrix4()); trees.setColorAt(i, new THREE.Color().setRGB(0, i ? 0.6 : 0.2, 0, THREE.LinearSRGBColorSpace)); }
  scene.add(root, trees, plain);
  draw(scene);
  for (const m of [trees, plain]) tracker.adoptMade(m, () => saveMesh(m));
  const shown = (o: any) => { let out: any; draw(scene, BLUE, () => { out = { material: o.material, paint: o.geometry.attributes.editPaint, tints: o.instanceColor }; }); return out; };
  for (const { asset } of copies) show(asset, BLUE);
  const leather = shown(mesh), wood = shown(trees), light = 0.2126 * ((128 / 255 + 0.055) / 1.055) ** 2.4;
  assert.deepEqual([leather.material.colorNode?.isNode, own.colorNode, mesh.material], [true, undefined, own]);
  near(leather.paint.getZ(0), 1, "all of the blue is paint");
  near(leather.paint.getW(0), 1 / light, "the leather's light becomes the paint's", 0.02);
  near(wood.paint.getW(0), 1 / (0.7152 * 0.4), "so does that of both trees together", 0.02);
  // three.js multiplies them onto what the material says, and green times blue is black. So they are in the material alone.
  assert.ok(wood.tints === null && trees.instanceColor?.getY(1) > 0.5, "the instances' colours count once");
  assert.ok(wood.material.colorNode?.isNode && !shown(plain).paint && !shown(plain).material.colorNode, "a plain material has nothing to give way");
  // Rays compile a look by themselves. What they can't read is missing from every reflection and casts no shadow.
  for (const o of [mesh, trees]) draw(scene, BLUE, () => {
    const { hybridSurface, used, dropped } = compileNodeMaterial(o.material, { hybrid: { attribute: resolver(o.geometry, o.isInstancedMesh ? 2 : 1, []) } });
    assert.deepEqual({ nodes: o.material.isNodeMaterial, hybridSurface, used, dropped }, { nodes: true, hybridSurface: true, used: ["colorNode"], dropped: [] });
  });
  trees.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(6).fill(0.5), 3);
  assert.notEqual(shown(trees).material, wood.material, "new colours need a look that reads them");
  for (const { asset } of copies) show(asset, []);
  assert.deepEqual([mesh.geometry, mesh.material, trees.geometry.attributes.editPaint], [g, own, undefined]);
  // A picture that comes later than the edit.
  const later = new THREE.Texture();
  mesh.material.map = later;
  show(copies[0].asset, BLUE);
  near(shown(mesh).paint.getW(0), 4, "a guess until then");
  later.image = map.image; later.colorSpace = map.colorSpace; later.needsUpdate = true;
  begin(BLUE);
  near(shown(mesh).paint.getW(0), 1 / light, "the picture's own light", 0.02);
});

test("numbers of the game's own in the place of colours stay, and a file's old paint is a tint", async () => {
  const { scene, root, mesh } = await game("rock"), g = mesh.geometry, count = g.attributes.position.count, red = plan([{ op: "recolor", color: "#ff0000" }]), top = plan([{ op: "recolor", color: "#ff0000", where: "top" }]);
  const map = new THREE.DataTexture(new Uint8Array(4).fill(128), 1, 1), sway = new THREE.BufferAttribute(Float32Array.from({ length: count * 3 }, (_, i) => i % 7), 3);
  g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2)); g.setAttribute("color", sway);
  mesh.material.map = map; scene.add(root); draw(scene);
  const { asset } = copies[0], worn = (steps: Step[]) => { let out: any; show(asset, steps); draw(scene, steps, () => { out = mesh.geometry; }); return out; };
  assert.deepEqual([...worn(red).attributes.color.array], [...sway.array], "the grass sways as before");
  assert.ok(worn(top).attributes.editPaint, "nothing reads them");
  show(asset, []);
  // Now the game's shader does. There is no other place for the colours of single corners.
  mesh.material = mesh.material.clone(); mesh.material.onBeforeCompile = () => {}; draw(scene);
  assert.throws(() => show(asset, top), /keeps other numbers where the colours of single places would go/);
  assert.equal(worn(red).attributes.color.array[1], sway.array[1]);
  show(asset, []);

  // An object that was exported with its paint. No loader but the editor's knows of that.
  const pictures = reader(), wood = dressed(bytesOf("rock"), { Rock: { color: checks([60, 100, 45], [40, 70, 30]) } }), was = loadModel(wood), file = saveModel(wood, was, evaluate(was, plan([{ op: "recolor", color: "#ff0000" }])).model);
  try {
    const loading = game("rock", undefined, file); while (!pictures.waiting.length) await new Promise(r => setTimeout(r)); await pictures.open(); await loading;
    assert.deepEqual([loadModel(file), copies[0].asset.model()].map(m => m.parts.some((p: any) => p.paint)), [true, false]);
  } finally { pictures.end(); }
});

test("a shader that the game has changed goes on hearing from it, in both of its materials", async () => {
  const { scene, root, mesh } = await game("rock"), own = mesh.material, compiled = new Map<any, any>(), renderer = { properties: { get: (m: any) => compiled.get(m) ?? compiled.set(m, {}).get(m) } };
  let kept: any;
  own.onBeforeCompile = (shader: any) => { shader.uniforms.wind = { value: 0 }; kept = shader; };
  /** What WebGLRenderer does with a material that it has not drawn yet. */
  const compile = (m: any) => { const shader = { uniforms: { color: { value: m.color } } as any, vertexShader: "#include <color_vertex>", fragmentShader: "#include <map_fragment>\n#include <color_fragment>" }; compiled.set(m, shader); m.onBeforeCompile(shader, renderer); return shader; };
  scene.add(root);
  draw(scene);
  const first = compile(own);
  kept.uniforms.wind.value = 1;
  show(copies[0].asset, plan([{ op: "recolor", color: "#ff0000" }]));
  const twin = swapper.materialOf(mesh), second = compile(twin);
  assert.notEqual(twin, own);
  assert.equal(second.uniforms.wind.value, 1, "the copy starts from what the game has set");
  kept.uniforms.wind.value = 2;
  assert.deepEqual([first, second].map(s => s.uniforms.wind.value), [2, 2]);
  assert.notEqual(first.uniforms.color.value, second.uniforms.color.value, "the colours stay their own");
  assert.equal(second.vertexShader, first.vertexShader, "without a picture the shader is the game's");
  assert.notEqual(twin.customProgramCacheKey(), own.customProgramCacheKey());
  // The game's own material is compiled again, for a new light, and is the one that the game hears of now.
  const third = compile(own);
  swapper.materialOf(mesh);
  kept.uniforms.wind.value = 3;
  assert.deepEqual([second, third].map(s => s.uniforms.wind.value), [3, 3]);
});

test("a light that flickers goes on flickering in its new colour", async () => {
  const { scene, root } = await game("lantern"), lamp = root.getObjectByName("Lamp"), light = lamp.material.emissiveIntensity;
  scene.add(root);
  draw(scene);
  saved = applyPlan([], { add: [{ op: "glow", color: "#ff0000", strength: 4, part: "Lamp" }, { op: "recolor", color: "#0000ff", part: "Lamp" }] }, ["Lamp"]);
  show(copies[0].asset, saved);
  for (let i = 1; i < 60; i++) {
    lamp.material.emissiveIntensity = light + i / 10;
    draw(scene, saved, () => assert.deepEqual([lamp.material.color.getHexString(), lamp.material.emissive.getHexString(), lamp.material.emissiveIntensity], ["0000ff", "ff0000", light + i / 10]));
  }
  // Passing its old value is not coming to rest there.
  lamp.material.emissiveIntensity = light;
  draw(scene, saved, () => assert.equal(lamp.material.emissiveIntensity, light));
  draw(scene); draw(scene);
  draw(scene, saved, () => assert.equal(lamp.material.emissiveIntensity, 4));
});

test("a colour that drifts or pulses does not make the edit blink, and one that settles gets the edit whatever else flickers", async () => {
  const { scene, mesh } = await game("rock"), { material } = mesh;
  mesh.material = material;
  scene.add(mesh);
  draw(scene);
  saved = plan([{ op: "recolor", color: "#ff0000" }, { op: "glow", color: "#ffffff", strength: 2 }]);
  show(copies[0].asset, saved);
  const shows = () => { let red = false; draw(scene, saved, () => { red = mesh.material.color.getHexString() === "ff0000"; }); return red; };
  assert.equal(shows(), true);
  const from = material.color.clone(), to = new THREE.Color("#ffa020"), white = new THREE.Color("#ffffff");
  // It ripens over 90 seconds: not one picture with the edit in it, and then it is back for good.
  let red = 0;
  for (let i = 1; i <= 5400; i++) { material.color.lerpColors(from, to, i / 5400); if (shows()) red++; }
  assert.equal(red, 0);
  for (let i = 0; i < 40; i++) shows();
  assert.equal(shows(), true);
  const rest = material.color.clone();
  for (let i = 1; i <= 1200; i++) { material.color.copy(rest).multiplyScalar(0.6 + 0.4 * Math.cos(i / 95)); if (shows() && i > 100) red++; }
  assert.equal(red, 0, "a slow pulse passes the old colour without a blink");
  // A hit that fades out in a moment, and is over.
  material.color.copy(rest); for (let i = 0; i < 40; i++) shows();
  for (let i = 0; i <= 12; i++) { material.color.lerpColors(white, rest, i / 12); assert.equal(shows(), false); }
  shows(); assert.equal(shows(), true);
  // A new colour for good, while the glow flickers on every frame.
  material.color.set("#00ff00");
  for (let i = 0; i < 40; i++) { material.emissiveIntensity = 1 + Math.sin(i); shows(); }
  material.emissiveIntensity = 5;
  draw(scene, saved, () => assert.deepEqual([mesh.material.color.getHexString(), mesh.material.emissiveIntensity], ["ff0000", 5]));
});

test("materials with constructors, data and code of their own", async () => {
  const { scene, mesh, root } = await game("rock"), { asset } = copies[0], red = plan([{ op: "recolor", color: "#ff0000" }]);
  class RockMaterial extends (THREE.MeshStandardNodeMaterial as { new(): any }) { constructor(options: any) { super(); this.color.set(options.color); this.wave = options.wave; } }
  const own = new RockMaterial({ color: "#336699", wave: { value: 1 } }) as any;
  // The game's object leads back to itself, which can't be written as JSON.
  own.userData = { owner: { material: own }, charge: { value: 0 } };
  mesh.material = own;
  scene.add(root);
  saved = red;
  draw(scene, red); show(asset, red);
  let calls = 0;
  mesh.onBeforeRender = () => { calls++; mesh.material.userData.charge.value += 1; mesh.material.color.offsetHSL(0, 0, -0.1); };
  for (let i = 0; i < 3; i++) draw(scene, red, () => {
    assert.deepEqual([mesh.material.color.getHexString(), mesh.material.constructor, mesh.material.wave === own.wave, mesh.material === own], ["ff0000", RockMaterial, true, false]);
    assert.notEqual(mesh.material.id, own.id);
    mesh.onBeforeRender();
  });
  assert.deepEqual([calls, own.userData.charge.value, own.color.getHexString()], [3, 3, "336699"], "the game's data is one and the same, and its writes don't reach the edit");
  // It keeps the material it finds while a picture is drawn, and puts that one back on later.
  let kept: any;
  draw(scene, red, () => { kept = mesh.material; });
  mesh.material = kept;
  draw(scene, red, () => assert.equal(mesh.material.color.getHexString(), "ff0000"));
  assert.equal(mesh.material, own);
  show(asset, []);
  assert.equal(color(mesh), "336699");
  // A material that can't be copied costs the edit's look, not the game's picture.
  show(asset, red);
  mesh.material = new Proxy(new THREE.MeshStandardMaterial({ color: "#336699" }), { ownKeys() { throw new Error("no"); } });
  for (let i = 0; i < 40; i++) draw(scene, red);
});

test("a flash of a material of its own shows, white or not, and leaves nothing behind", async () => {
  const { scene, mesh, root } = await game("rock"), map = new THREE.Texture(), own = new THREE.MeshStandardMaterial({ color: "#ffffff", map });
  mesh.material = own;
  scene.add(root);
  draw(scene);
  saved = plan([{ op: "recolor", color: "#ff0000" }]);
  show(copies[0].asset, saved);
  const seen = () => { let out: any; draw(scene, saved, () => { out = mesh.material; }); return out; };
  assert.equal(seen().color.getHexString(), "ff0000");
  for (const flash of [new THREE.MeshBasicMaterial({ color: "#ffffff" }), new THREE.MeshStandardMaterial({ color: "#ffffff" })]) { mesh.material = flash; assert.equal(seen(), flash); mesh.material = own; seen(); }
  // A hit puts on a copy with a red glow, and the game throws it away.
  let freed = 0;
  for (let hit = 0; hit < 1500; hit++) {
    const flash = own.clone();
    flash.emissive.set("#ff0000");
    mesh.material = flash;
    const worn = seen();
    if (hit < 100) { assert.deepEqual([worn.color.getHexString(), worn.emissive.getHexString()], ["ff0000", "ff0000"]); worn.addEventListener("dispose", () => { freed++; }); }
    mesh.material = own; flash.dispose(); seen();
    if (swapper.untidy) swapper.tidy();
  }
  assert.equal(freed, 100);
});

test("copies with different looks are worked out once each", async () => {
  const { scene, mesh } = await game("rock"), high = top(mesh), looks = ["#aa3333", "#33aa33", "#3333aa"].map(color => Object.assign(mesh.material.clone(), { color: new THREE.Color(color) }));
  const add = (i: number) => { const m = mesh.clone(); m.material = looks[i % 3]; scene.add(m); return m; };
  for (let i = 0; i < 9; i++) add(i);
  draw(scene);
  saved = plan([{ op: "flatten" }, { op: "cover", with: "moss" }]);
  show(copies[0].asset, saved);
  const { asset } = copies[0], built = (swapper as any).built as Map<string, unknown>, size = built.size, shapes = new Set();
  assert.equal(new Set(scene.children.map((m: any) => m.geometry)).size, 3, "one for each look");
  for (let i = 0; i < 30; i++) shapes.add((add(i), draw(scene), (scene.children.at(-1) as any).geometry));
  assert.deepEqual([built.size, shapes.size], [size, 3]);
  // An object that changes between two colours for good, again and again.
  saved = plan([{ op: "flatten" }, { op: "recolor", color: "#ff0000" }]);
  show(asset, saved); swapper.tidy(0);
  let reshaped = 0;
  swapper.onShape = () => { reshaped++; };
  const calm = built.size;
  for (let turn = 0; turn < 20; turn++) { looks[0].color.set(turn % 2 ? "#aa3333" : "#ffff00"); for (let i = 0; i < 40; i++) draw(scene); }
  assert.deepEqual([built.size, reshaped], [calm + 1, 0], "one more look, and no new shape for the physics");
  swapper.onShape = () => {};
  // With little time the clicked copy goes first, and the others follow.
  saved = plan([{ op: "scale", height: 2 }]);
  const last = asset.copies.at(-1), change = swapper.prepareChange(asset, saved, last, () => true);
  assert.equal(change.late > 0, true);
  change.show();
  const tops = () => [last.meshes.values().next().value.deref(), scene.children[1]].map(m => Math.round(top(m) / high * 10) / 10);
  assert.deepEqual(tops().map(t => t === 2), [true, false], "the clicked one");
  show(asset, saved);
  assert.deepEqual(tops(), [2, 2], "and the rest");
});

test("what the game has set on a geometry stays: instances, live buffers, texture places, bounds and the drawn range", async () => {
  const { scene, mesh } = await game("rock"), g = mesh.geometry, count = g.attributes.position.count, red = plan([{ op: "recolor", color: "#ff0000" }]), { asset } = copies[0];
  const many = new THREE.InstancedMesh(g, mesh.material, 5), tint = new THREE.InstancedBufferAttribute(new Float32Array(15), 3), wave = new THREE.BufferAttribute(new Float32Array(count), 1);
  g.setAttribute("aTint", tint); g.setAttribute("aWave", wave);
  for (let i = 0; i < count; i++) g.attributes.uv.setXY(i, 0.25, 0.75);
  g.attributes.uv.needsUpdate = true;
  g.computeBoundingSphere(); g.boundingSphere.radius = 1e6;
  g.setDrawRange(0, 300);
  scene.add(mesh, many);
  draw(scene);
  show(asset, red);
  assert.equal(mesh.geometry, g, "an edit of the look alone leaves the geometry as it is");
  show(asset, plan([{ op: "scale", height: 2 }]));
  const tall = mesh.geometry;
  assert.notEqual(tall.attributes.position, g.attributes.position);
  for (const name of ["uv", "aTint", "aWave"]) assert.equal(tall.attributes[name], g.attributes[name], name);
  assert.deepEqual([tall.boundingSphere.radius, tall.drawRange === g.drawRange, many.geometry === tall], [1e6, true, true]);
  // With other vertices each point still gets the game's own values, and what belongs to an instance stays that.
  show(asset, plan([{ op: "flatten", amount: 1 }, { op: "cover", with: "moss" }]));
  const flat = mesh.geometry, n = flat.attributes.position.count;
  assert.notEqual(n, count);
  assert.equal(flat.attributes.aTint, tint);
  assert.deepEqual([flat.attributes.aWave.count, flat.attributes.uv.count], [n, n]);
  for (let i = 0; i < n; i++) { near(flat.attributes.uv.getX(i), 0.25, "u"); near(flat.attributes.uv.getY(i), 0.75, "v"); }
  assert.ok(flat.boundingSphere.radius >= 1e6);
  const share = flat.index.count / g.index.count;
  near(flat.drawRange.count / 300, share, "the same share of the faces", 0.02);
  g.setDrawRange(0, 600); near(flat.drawRange.count / 600, share, "which goes on", 0.02);
  flat.setDrawRange(0, 900); assert.equal(g.drawRange.count, 900);
});

test("objects in a bundle are recorded again for an edit, and only then", async () => {
  const { scene, mesh } = await game("rock"), bundle = new THREE.BundleGroup();
  bundle.add(mesh); scene.add(bundle);
  draw(scene);
  const heard = () => { const { version } = bundle; draw(scene, saved); draw(scene, saved); return bundle.version - version; };
  assert.equal(heard(), 0);
  saved = plan([{ op: "recolor", color: "#ff0000" }]);
  const { version } = bundle;
  show(copies[0].asset, saved);
  assert.ok(bundle.version > version);
  assert.equal(heard(), 1); assert.equal(heard(), 0);
  mesh.material.color.set("#ffffff"); assert.equal(heard(), 1); assert.equal(heard(), 0);
});

test("a look that is only there for the first picture of a frame is not what the edit starts from", async () => {
  const red = plan([{ op: "recolor", color: "#ff0000" }]), { scene, mesh, root } = await game("rock", red), own = mesh.material, black = new THREE.MeshBasicMaterial({ color: "#000000" });
  scene.add(root);
  // As in selective bloom: everything black for one picture, then the picture itself, on every frame.
  const frame = () => {
    let out = "";
    begin();
    mesh.material = black; picture(scene); mesh.material = own;
    picture(scene, red, () => { out = mesh.material.color.getHexString(); });
    return out;
  };
  const seen = Array.from({ length: 5 }, frame);
  assert.deepEqual(seen.slice(1), ["ff0000", "ff0000", "ff0000", "ff0000"]);
});

test("vertex colours that the game or the file gave a mesh stay, and are not switched on where the game shows none", async () => {
  const { scene, mesh } = await game("rock"), n = mesh.geometry.attributes.position.count, tall = plan([{ op: "scale", height: 1.5 }]);
  // Painted by the game, three numbers a point, before the first picture.
  mesh.geometry.setAttribute("color", new THREE.BufferAttribute(Float32Array.from({ length: n * 3 }, (_, i) => i % 3 ? 0.1 : 0.9), 3));
  mesh.material.vertexColors = true;
  const plain = mesh.clone();
  plain.material = new THREE.MeshStandardMaterial();
  scene.add(mesh, plain);
  draw(scene);
  // The colour shown at the topmost point, which moss at the bottom leaves alone.
  const { asset } = copies[0], crown = (m: any) => {
    const { position, color } = m.geometry.attributes;
    let best = 0;
    for (let i = 1; i < position.count; i++) if (position.getY(i) > position.getY(best)) best = i;
    const c = swapper.materialOf(m).color;
    return [color.getX(best) * c.r, color.getY(best) * c.g, color.getZ(best) * c.b].map((v) => Math.round(v * 1000));
  }, painted = crown(mesh);
  for (const steps of [tall, plan([{ op: "cover", with: "moss", amount: 0.1, where: "bottom" }])]) {
    show(asset, steps);
    assert.deepEqual(crown(mesh), painted);
  }
  show(asset, tall);
  assert.equal(swapper.materialOf(plain).vertexColors, false);
  show(asset, []);
  assert.equal(plain.material.vertexColors, false);
  // Loaded shapes can still be joined with others before they are drawn.
  const { mergeGeometries } = await load("three/addons/utils/BufferGeometryUtils.js"), box = new THREE.BoxGeometry();
  const loaded = (await game("rock")).mesh.geometry;
  assert.deepEqual(Object.keys(loaded.attributes).sort(), Object.keys(box.attributes).sort());
  assert.ok(mergeGeometries([loaded, box]));
});

test("a shape that comes and goes keeps the edit, and what the game keeps on it", async () => {
  const { scene, mesh } = await game("rock", TALL), high = top(mesh), whole = mesh.geometry, broken = new THREE.BoxGeometry(1, 1, 1);
  whole.boundsTree = { raycastFirst: () => "hit" };
  scene.add(mesh);
  draw(scene);
  for (let i = 0; i < 60; i++) {
    mesh.geometry = broken; draw(scene); assert.equal(mesh.geometry, broken);
    mesh.geometry = whole; draw(scene); near(top(mesh), high * 2, `time ${i}`);
  }
  // A list that changes while another shape is there goes on afterwards.
  mesh.geometry = broken; draw(scene);
  saved = plan([{ op: "scale", height: 3 }]);
  const second = mesh.clone(); second.geometry = whole; scene.add(second);
  draw(scene);
  mesh.geometry = whole; draw(scene); near(top(mesh), high * 3, "the newest edit");
  assert.equal(mesh.geometry.boundsTree.raycastFirst(), "hit");
});

test("an outline drawn around an object follows its shape and keeps its colour", async () => {
  const { scene, mesh } = await game("rock"), outline = new THREE.Mesh(mesh.geometry, new THREE.MeshBasicMaterial({ color: "#000000", side: THREE.BackSide }));
  mesh.add(outline);
  const second = mesh.clone();
  scene.add(mesh, second);
  draw(scene);
  assert.deepEqual(copies.map(c => [c.id, c.echoes.length]), [["rock#1", 1], ["rock#2", 1]]);
  show(copies[0].asset, plan([{ op: "scale", height: 2 }, { op: "recolor", color: "#0000ff" }], ["rock#2"]));
  assert.deepEqual([second.geometry === second.children[0].geometry, color(second), color(second.children[0]), mesh.geometry === outline.geometry, color(mesh) === "0000ff"], [true, "0000ff", "000000", true, false]);
  assert.notEqual(second.geometry, mesh.geometry);
});

test("a rider and its horse, and armour and its wearer, are scaled one by one", async () => {
  const skin = (r: any) => r.getObjectByProperty("isSkinnedMesh", true);
  const horse = await game("sprout"), { scene } = horse, rider = await parse(bytesOf("sprout"), Object.assign(new GLTFLoader(), { liveEditURL: "http://game/assets/rider.glb" }));
  const armour = await parse(bytesOf("sprout"), Object.assign(new GLTFLoader(), { liveEditURL: "http://game/assets/armour.glb" }));
  const size = (m: any) => { scene.updateMatrixWorld(true); const b = new THREE.Box3(), v = new THREE.Vector3(); for (let i = 0; i < m.geometry.attributes.position.count; i++) b.expandByPoint(m.getVertexPosition(i, v).applyMatrix4(m.matrixWorld)); return b.getSize(v).y; };
  scene.add(horse.root);
  const [h, r, a] = [horse.root, rider.scene, armour.scene].map(skin), high = size(h);
  h.skeleton.bones.at(-1).add(rider.scene);
  h.parent.add(a); a.bind(h.skeleton, h.bindMatrix);
  draw(scene);
  const [mount, up, plate] = ["sprout", "rider", "armour"].map(n => tracker.assets.get(`assets/${n}.glb`)), by = (n: number) => applyPlan([], { add: [{ op: "scale", size: n }] }, ["Sprout"]);
  const sizes = () => [h, r, a].map(m => Math.round(size(m) / high * 100) / 100);
  show(up, by(1.5));
  assert.deepEqual(sizes(), [1, 1.5, 1]);
  show(plate, by(1.2));
  assert.deepEqual(sizes(), [1, 1.5, 1.2]);
  show(mount, by(2));
  assert.deepEqual(sizes(), [2, 3, 2.4], "what hangs on the horse grows with it");
  show(up, applyPlan([], { add: [{ op: "recolor", color: "#ff0000" }] }, ["Sprout"])); show(plate, []);
  assert.deepEqual(sizes(), [2, 2, 2]);
  show(mount, []);
  assert.deepEqual(sizes(), [1, 1, 1]);
});

test("a change that a material can't show is reported", async () => {
  const { scene, mesh } = await game("rock"), look = (material: any, op: Plan["add"]) => { mesh.material = material; return show(copies[0].asset, plan(op)).notes.join(); };
  scene.add(mesh);
  assert.match(look(new THREE.MeshLambertMaterial(), [{ op: "finish", shine: 0.9 }]), /no shine/);
  assert.match(look(new THREE.MeshBasicMaterial(), [{ op: "glow", strength: 2 }]), /no glow/);
  const own = new THREE.MeshStandardNodeMaterial();
  own.colorNode = {};
  assert.match(look(own, [{ op: "recolor", color: "#ff0000" }]), /own shader/);
  assert.equal(look(new THREE.MeshStandardMaterial(), [{ op: "finish", shine: 0.9 }, { op: "recolor", color: "#ff0000" }]), "");
});

test("a mesh built in code gets its key and number when it is first drawn", () => {
  saved = undefined; tracker.assets.clear(); tracker.wanted.clear();
  const scene = new THREE.Scene(), brick = (x: number) => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1.25, 1)); m.position.x = x; scene.add(m); return m; };
  const bricks = [0, 1, 2].map(brick);
  // Turned, moved and named after it was put into the scene.
  const cone = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1, 16));
  scene.add(cone);
  cone.geometry.rotateX(Math.PI / 2); cone.geometry.translate(0, 0.5, 0); cone.name = "Tower";
  draw(scene);
  scene.remove(bricks[0]);
  const save = () => bytesOf("rock"), tag = tracker.adoptMade(bricks[2], save);
  assert.equal(tag.copy.id, "Box#3");
  assert.equal(tracker.reshaped(cone), false);
  assert.match(tracker.adoptMade(cone, save).asset.key, /^code:Tower-/);
  cone.geometry.translate(0, 1, 0);
  assert.equal(tracker.reshaped(cone), true);
  // Cloned or built anew, every later one gets a number of its own, also when earlier ones are gone.
  const late = [bricks[2].clone(), brick(5), bricks[1].clone()];
  scene.add(...late);
  draw(scene);
  assert.deepEqual(late.map(m => tracker.tag(m).copy.id), ["Box#4", "Box#5", "Box#6"]);
  tracker.wanted.set("code:Gate-0011", bytesOf("rock"));
  assert.deepEqual(tracker.missing(), ["code:Gate-0011"]);
});

test("a shape that the game makes with random numbers has its edit on the next launch too", () => {
  let chances = 0;
  tracker.chances = () => chances;
  /** The game starts anew. `kept`: what was saved before. */
  const launch = (kept: [string, Uint8Array][], build: (rock: (x: number, random?: boolean) => any) => any[]) => {
    saved = undefined; tracker.assets.clear();
    for (const m of [tracker.wanted, tracker.handmade, tracker.kinds, tracker.known]) m.clear();
    for (const [key, bytes] of kept) tracker.wanted.set(key, bytes);
    const scene = new THREE.Scene(), made = build((x, random = true) => {
      const g = new THREE.DodecahedronGeometry(1, 1), p = g.attributes.position;
      for (let i = 0; i < p.count; i++) p.setX(i, p.getX(i) * (random ? 0.85 + Math.random() * 0.3 : 1 + x / 100));
      if (random) chances += p.count;
      const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial()); m.name = "rock " + x; m.position.x = 3 * x; scene.add(m);
      return m;
    });
    draw(scene);
    return made;
  }, save = (m: any): [string, Uint8Array] => { let bytes!: Uint8Array; const tag = tracker.adoptMade(m, (mesh: any, nth?: number) => bytes = saveMesh(mesh, nth)); return [tag.asset.key, bytes]; };
  const keyOf = (m: any) => tracker.tag(m)?.asset.key;

  const first = launch([], rock => [0, 1, 2].map(x => rock(x))), kept = save(first[1]);
  const next = launch([kept], rock => [0, 1, 2].map(x => rock(x)));
  assert.deepEqual(next.map(keyOf), [undefined, kept[0], undefined], "the second one again");
  assert.deepEqual(tracker.missing(), []);
  const { array } = next[1].geometry.attributes.position, box = new THREE.Box3().setFromArray([...array]), model = tracker.assets.get(kept[0]).model();
  near(Math.max(...model.parts[0].position.filter((_: number, i: number) => i % 3 === 0)), box.max.x, "the edits work on the shape that is here", 1e-6);
  // The very shape that was saved goes first, wherever it comes.
  const same = launch([kept], rock => { const a = rock(0), b = rock(1), c = rock(2); c.geometry = first[1].geometry; return [a, b, c]; });
  assert.deepEqual(same.map(keyOf), [undefined, undefined, kept[0]]);
  // A shape without chance is the same on every launch. If it isn't there, nothing else is it.
  const [plain] = launch([], rock => [rock(1, false)]), fixed = save(plain);
  assert.deepEqual(launch([fixed], rock => [rock(2, false), rock(3)]).map(keyOf), [undefined, undefined]);
  assert.deepEqual(tracker.missing(), [fixed[0]]);
  tracker.chances = () => 0;
});

test("a loader of an older three.js, which doesn't announce itself, is found all the same", () => {
  class Old extends THREE.Loader { load() {} parse() { return "parsed"; } setMeshoptDecoder() {} register() {} }
  const { parse } = Old.prototype, bus = (globalThis as any).__THREE_DEVTOOLS__;
  (globalThis as any).__THREE_DEVTOOLS__ = undefined;
  let made: any;
  try { made = new (Old as any)(); } finally { (globalThis as any).__THREE_DEVTOOLS__ = bus; }
  assert.notEqual(Old.prototype.parse, parse, "its parse() is watched");
  assert.equal(made.parse(new ArrayBuffer(8), ""), "parsed");
  made.requestHeader.key = "1";
  assert.deepEqual([made.requestHeader, new (Old as any)().requestHeader], [{ key: "1" }, {}]);
});

test("a scaled animated object plays its clip at the new size, in the game and from the saved file", async () => {
  const add: Plan["add"] = [{ op: "scale", size: 2 }, { op: "scale", height: 1.5 }, { op: "cover", with: "moss", thickness: 0 }];
  const { gltf, scene, root } = await game("sprout"), skin = (r: any) => r.getObjectByProperty("isSkinnedMesh", true);
  const saved = await parse(run("sprout", { add }, {}).saved), plain = await parse(bytesOf("sprout"));
  scene.add(root);
  draw(scene);
  const tick = (r: any, clips: any[], at: number) => { const m = new THREE.AnimationMixer(r); m.clipAction(clips[0]).play(); m.setTime(at); r.updateMatrixWorld(true); skin(r).skeleton.update(); };
  const points = (r: any) => { const mesh = skin(r), out: any[] = []; for (let i = 0; i < 200; i++) out.push(mesh.getVertexPosition(i, new THREE.Vector3()).applyMatrix4(mesh.matrixWorld)); return out; };
  const { asset } = copies[0], hat = new THREE.Object3D(), bone = skin(root).skeleton.bones.at(-1), original = skin(root).geometry;
  bone.add(hat);
  show(asset, applyPlan([], { add }, ["Sprout"]));
  const base = new THREE.Box3().setFromBufferAttribute(original.attributes.position), middle = base.getCenter(new THREE.Vector3()).setY(base.min.y), grow = new THREE.Vector3(2, 3, 2);
  for (const at of [0, 0.4, 0.9]) {
    for (const [r, clips] of [[root, gltf.animations], [saved.scene, saved.animations], [plain.scene, plain.animations]]) tick(r, clips, at);
    const want = points(plain.scene).map(p => p.sub(middle).multiply(grow).add(middle));
    for (const [name, r] of [["game", root], ["file", saved.scene]]) for (const [i, p] of points(r).entries()) near(p.distanceTo(want[i]), 0, `${name}, vertex ${i} at ${at} s`, 2e-3);
    const tip = new THREE.Vector3().setFromMatrixPosition(plain.scene.getObjectByName(bone.name).matrixWorld).sub(middle).multiply(grow).add(middle);
    near(hat.getWorldPosition(new THREE.Vector3()).distanceTo(tip), 0, "what hangs on a bone", 2e-3);
  }
  // A click on the big one is described at its new size, and undo gives everything back.
  const picker = new Picker(tracker, swapper), camera = new THREE.PerspectiveCamera(), top = new THREE.Box3().setFromObject(root, true).max.y;
  const half = points(root).filter(p => Math.abs(p.y - top * 0.5) < top * 0.1), aim = half.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(half.length);
  const found = picker.along(new THREE.Raycaster(aim.clone().setZ(9), new THREE.Vector3(0, 0, -1)), { scene, camera });
  near(found.clicked.height, aim.y / top, "the height of the click", 0.05);
  near(found.place.at[1], aim.y, "the clicked place in the asset's space", top * 0.05);
  near(found.clicked.size[1], top, "the size the model hears of", 0.05);
  show(asset, []);
  assert.equal(skin(root).geometry, original);
  tick(root, gltf.animations, 0.4); tick(plain.scene, plain.animations, 0.4);
  const was = points(plain.scene);
  for (const [i, p] of points(root).entries()) near(p.distanceTo(was[i]), 0, "after undo", 1e-6);
});

test("a file is read from text without a look at every letter through an iterator", () => {
  // Uint8Array.from() does that, and a game stands still for seconds at its start when its edits have large pictures.
  const bytes = Uint8Array.from({ length: 100000 }, (_, i) => i * 7), text = toBase64(bytes), proto = String.prototype as any, own = proto[Symbol.iterator];
  let letters = 0;
  proto[Symbol.iterator] = function* () { for (const c of { [Symbol.iterator]: () => own.call(this) }) { letters++; yield c; } };
  let back: Uint8Array;
  try { back = fromBase64(text); } finally { proto[Symbol.iterator] = own; }
  assert.deepEqual([letters, Buffer.compare(back, bytes)], [0, 0]);
});

test("a flat shape's missing direction is its normal", () => {
  const flat = new THREE.PlaneGeometry(20, 20, 4, 4), from = flat.attributes.position.array.slice();
  const turn = new THREE.Matrix4().makeRotationX(-Math.PI / 2), more = turn.clone().scale(new THREE.Vector3(2, 2, 2)).setPosition(3, 4, 5);
  for (const m of [new THREE.Matrix4(), turn, more]) {
    const to = flat.clone().applyMatrix4(m).attributes.position.array, found = fitAffine(from, to);
    const bump = new THREE.Vector3(1, 2, 0.5);
    near(bump.clone().applyMatrix4(found).distanceTo(bump.clone().applyMatrix4(m)), 0, "a bump on the plane");
  }
  assert.equal(fitAffine(from, from.map((v: number, i: number) => i === 5 ? v + 1 : v)), null);
});

test("colliders far from every copy are passed over, and those that are gone are forgotten", async () => {
  await (rapier.default ?? rapier).init();
  const R = rapier.default ?? rapier, geometry = new THREE.IcosahedronGeometry(1, 6), colliders = new Colliders(() => geometry) as any, world = new R.World({ x: 0, y: 0, z: 0 });
  colliders.watch(R);
  for (let i = 0; i < 5000; i++) world.removeCollider(world.createCollider(R.ColliderDesc.ball(0.05)), false);
  assert.ok(colliders.all.length <= 1024);
  const scene = new THREE.Scene();
  const rocks = Array.from({ length: 40 }, (_, i) => { const m = new THREE.Mesh(geometry); m.position.set(i * 4, 0, 0); scene.add(m); return { id: `rock#${i + 1}`, meshes: new Map([["0/0", new WeakRef(m)]]), mesh: m }; });
  for (const { mesh } of rocks) world.createCollider(R.ColliderDesc.ball(1).setTranslation(mesh.position.x, 0, 0));
  for (let i = 0; i < 400; i++) world.createCollider(R.ColliderDesc.cuboid(1, 1, 1).setTranslation(i, 50, 0));
  let reads = 0;
  const { getX, count } = geometry.attributes.position;
  geometry.attributes.position.getX = function (i: number) { reads++; return getX.call(this, i); };
  const big = geometry.clone().scale(1, 2, 1), before = new Map(rocks.map(r => [r.mesh, geometry]));
  for (const { mesh } of rocks) mesh.geometry = big;
  assert.equal(colliders.follow(rocks, before, rocks), 40);
  assert.ok(reads > 0 && reads <= 80 * count, `${reads / count} close looks at 440 colliders and 40 copies`);
});

test("the trimesh of flat ground follows an edit that raises it", async () => {
  await (rapier.default ?? rapier).init();
  const R = rapier.default ?? rapier, geometry = new THREE.PlaneGeometry(20, 20, 40, 40).rotateX(-Math.PI / 2), colliders = new Colliders(() => geometry);
  colliders.watch(R);
  const world = new R.World({ x: 0, y: -9.81, z: 0 }), mesh = new THREE.Mesh(geometry);
  new THREE.Scene().add(mesh);
  world.createCollider(R.ColliderDesc.trimesh(geometry.attributes.position.array.slice(), Uint32Array.from(geometry.index.array), R.TriMeshFlags.FIX_INTERNAL_EDGES));
  const copy = { id: "ground#1", meshes: new Map([["0/0", new WeakRef(mesh)]]) }, raised = geometry.clone();
  for (let i = 0; i < raised.attributes.position.count; i++) raised.attributes.position.setY(i, Math.sin(i));
  mesh.geometry = raised;
  // A level that was played before: its world is gone.
  const old = new R.World({ x: 0, y: 0, z: 0 });
  old.createCollider(R.ColliderDesc.ball(1));
  old.free();
  assert.equal(colliders.follow([copy], new Map([[mesh, geometry]]), [copy]), 1);
  world.step();
  const [{ shape }] = (world as any).colliders.getAll();
  near(shape.vertices[4], Math.sin(1), "a point of the collider");
  assert.equal(shape.flags, R.TriMeshFlags.FIX_INTERNAL_EDGES, "nothing trips over the edges inside it, as before");
});

/** The game's collision shapes, followed as the tool does it: after an edit, and at the start of every frame. */
async function physics() {
  const R: any = rapier.default ?? rapier, colliders = new Colliders((g: any) => tracker.original(g));
  await R.init();
  colliders.watch(R);
  swapper.onShape = (list: { mesh: any; before: any }[]) => {
    const { asset } = tracker.tag(list[0].mesh).copy;
    colliders.follow([...new Set(list.map(l => tracker.tag(l.mesh).copy))], new Map(list.map(l => [l.mesh, l.before])), asset.copies);
  };
  const height = (c: any) => c.shape.vertices ? new THREE.Box3().setFromArray(c.shape.vertices).getSize(new THREE.Vector3()).y : 2 * (c.halfExtents()?.y ?? c.radius());
  return { R, world: new R.World({ x: 0, y: 0, z: 0 }), height, frame: (scene: any) => { colliders.meet(() => swapper.edited()); draw(scene); } };
}
const tall = (mesh: any) => { const b = new THREE.Box3().setFromObject(mesh, true); return b.max.y - b.min.y; };

test("the colliders of objects that come after an edit, and those that the game resizes, have the size of what is on screen", async () => {
  const { R, world, height, frame } = await physics(), { root, scene, mesh } = await game("crate", []), size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()), { asset } = tracker.tag(mesh);
  const crates: { o: any; c: any }[] = [], same = (what: string, by = 1) => { world.step(); for (const [i, { o, c }] of crates.entries()) near(height(c), tall(o) * by, `${what}, crate ${i}`); };
  // The file itself stands where the first crate does, and is in no scene.
  const spawn = (x: number, [a, b, d] = size.toArray()) => { const o = root.clone(); o.position.x = x; scene.add(o); const body = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(x, b / 2, 0)); crates.push({ o, c: world.createCollider(R.ColliderDesc.cuboid(a / 2, b / 2, d / 2), body) }); };
  spawn(0); spawn(3); frame(scene);
  saved = TALL; show(asset, TALL); same("edited");
  spawn(6); for (let i = 0; i < 3; i++) frame(scene);
  same("one made later");
  near(height(crates[2].c), 2 * size.y, "twice as tall");
  // Crushed to half its height.
  for (const { o, c } of crates) { const h = c.halfExtents(); o.scale.y = 0.5; c.setHalfExtents({ x: h.x, y: h.y / 2, z: h.z }); }
  frame(scene); same("crushed");
  saved = []; show(asset, []); same("undone");
  near(height(crates[0].c), size.y / 2, "still crushed");
  // An edit of the first one alone. One that is made later doesn't have it.
  const { copy } = tracker.tag(crates[0].o.getObjectByProperty("isMesh", true));
  saved = plan([{ op: "scale", height: 2 }], [copy.id]); show(asset, saved);
  spawn(9, [size.x, size.y, size.z]); for (let i = 0; i < 3; i++) frame(scene);
  same("only the first");
  assert.ok(Math.abs(tall(crates[3].o) - size.y) < 1e-3);
  swapper.onShape = () => {};
});

test("parts from another program go on the game's own objects, with what it has given them, and its colliders follow", async () => {
  const { R, world, height, frame } = await physics(), { root, scene, mesh } = await game("rock", []), { asset } = tracker.tag(mesh), { geometry } = mesh, bytes = bytesOf("rock"), { count } = geometry.attributes.position;
  const from = (high: number, on?: string[]) => replaced(bytes, elsewhere(bytes, p => roofed(p, high)), on);
  // A number for every vertex, for the wind in a shader of the game's own.
  geometry.setAttribute("wind", new THREE.BufferAttribute(Float32Array.from({ length: count }, (_, i) => geometry.attributes.position.getY(i)), 1));
  const second = root.clone(), rocks = [mesh, second.getObjectByProperty("isMesh", true)], was = tall(mesh), points = geometry.attributes.position.array.slice();
  second.position.x = 5; scene.add(root, second);
  const size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()), middle = new THREE.Box3().setFromObject(root).getCenter(new THREE.Vector3());
  const hulls = [0, 5].map(x => world.createCollider(R.ColliderDesc.convexHull(points).setTranslation(x, 0, 0))), solid = world.createCollider(R.ColliderDesc.trimesh(points, Uint32Array.from(geometry.index.array))), box = world.createCollider(R.ColliderDesc.cuboid(size.x / 2, size.y / 2, size.z / 2).setTranslation(5 + middle.x, middle.y, middle.z));
  // Two whose vertices were joined first, or taken apart.
  const others = [mergeVertices(new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(points, 3)).setIndex(geometry.index)), geometry.toNonIndexed()].map(g => world.createCollider(R.ColliderDesc.trimesh(g.attributes.position.array, g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: g.attributes.position.count }, (_, i) => i))));
  assert.notEqual(others[0].shape.vertices.length, others[1].shape.vertices.length);
  frame(scene);
  for (const [high, on] of [[0.6, ["rock#1"]], [0.9, undefined], [0.4, undefined]] as [number, string[] | undefined][]) {
    saved = from(high, on); show(asset, saved); world.step();
    const [a, b] = rocks.map(tall), { attributes, index } = rocks[0].geometry;
    assert.ok(a > was + high * 0.8, `${high}: ${a} from ${was}`);
    near(b, on ? was : a, "the other one");
    assert.deepEqual([Object.keys(attributes).sort(), index.count], [Object.keys(geometry.attributes).sort(), geometry.index.count + 6]);
    for (const [name, l] of Object.entries(attributes) as [string, any][]) assert.equal(l.count, count + 6, name);
    for (let i = 0; i < count; i++) assert.equal(attributes.wind.getX(i), geometry.attributes.wind.getX(i));
    for (const [c, m] of [[hulls[0], a], [hulls[1], b], [solid, a], [box, b], ...others.map(c => [c, a])]) near(height(c), m, "a collider", 0.01);
  }
  // Undone, everything is the game's own again.
  saved = []; show(asset, []); world.step();
  for (const r of rocks) assert.equal(r.geometry, geometry);
  for (const c of [...hulls, solid, box, ...others]) near(height(c), was, "a collider afterwards", 0.01);
  swapper.onShape = () => {};
});

test("parts from another program keep what the game has made of the old ones", async () => {
  // Each copy has its own cell of a picture.
  const rock = bytesOf("rock"), roof = elsewhere(rock, p => roofed(p));
  for (const back of [roof, elsewhere(rock, p => ({ ...roofed(p), rest: [] }))]) {
    const { scene, mesh } = await game("rock"), { uv } = mesh.geometry.attributes;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, 0.5 + uv.getX(i) % 1 / 4, 0.75 + uv.getY(i) % 1 / 4);
    scene.add(mesh); draw(scene);
    saved = replaced(rock, back); show(copies[0].asset, saved); draw(scene);
    const now = mesh.geometry.attributes.uv;
    assert.notEqual(now, uv);
    for (let i = 0; i < uv.count; i++) { near(now.getX(i), uv.getX(i), "u of vertex " + i, 1e-4); near(now.getY(i), uv.getY(i), "v of vertex " + i, 1e-4); }
  }
  // Its own material does not show the colours that the vertices have in the file.
  const dark = elsewhere(rock, p => ({ color: Float32Array.from({ length: p.position.length / 3 * 4 }, (_, i) => i % 4 === 3 ? 1 : 0.1) })), { scene, mesh } = await game("rock", undefined, dark);
  mesh.material = new THREE.MeshStandardMaterial({ color: "#c08040" });
  scene.add(mesh); draw(scene);
  saved = replaced(dark, elsewhere(dark, p => roofed(p))); show(copies[0].asset, saved);
  draw(scene, saved, () => assert.deepEqual([mesh.material.vertexColors, color(mesh)], [false, "c08040"]));
  // Numbers that a small format can't hold get a larger one.
  const w = new GlbWriter(readGLB(rock)), wide = loadModel(rock).parts[0].rest[0].array;
  w.json.meshes![0].primitives[0].attributes.TEXCOORD_0 = w.add(Uint16Array.from(wide, v => Math.round((v - Math.floor(v)) * 65535)), "VEC2", { target: 34962, normalized: true });
  const small = w.finish(), other = await game("rock", undefined, small), before = other.mesh.geometry.attributes.uv;
  assert.equal(before.array.constructor, Uint16Array);
  other.scene.add(other.mesh); draw(other.scene);
  saved = replaced(small, elsewhere(small, p => ({ rest: p.rest.map(r => ({ name: r.name, size: r.size, array: r.array.map(v => v * 1.8) })) }))); show(copies[0].asset, saved); draw(other.scene);
  for (let i = 0; i < before.count; i++) near(other.mesh.geometry.attributes.uv.getX(i), before.getX(i) * 1.8, "u of vertex " + i, 1e-3);
  // So do places from 0 to 1 where the file has whole numbers, which its material scales.
  w.json.meshes![0].primitives[0].attributes.TEXCOORD_0 = w.add(Uint16Array.from(wide, v => Math.round((v - Math.floor(v)) * 4095)), "VEC2", { target: 34962 });
  const whole = await game("rock", undefined, w.finish()), flat = elsewhere(rock, p => ({ rest: p.rest.map(r => ({ ...r, array: r.array.map(v => (v - Math.floor(v)) / 2) })) }));
  assert.deepEqual([whole.mesh.geometry.attributes.uv.array.constructor, whole.mesh.geometry.attributes.uv.normalized], [Uint16Array, false]);
  whole.scene.add(whole.mesh); draw(whole.scene);
  saved = replaced(rock, flat); show(copies[0].asset, saved); draw(whole.scene);
  const places = [flat, whole.mesh.geometry.attributes.uv].map(o => (o instanceof Uint8Array ? loadModel(o).parts[0].rest[0].array : o.array) as Float32Array);
  for (const [i, v] of places[1].entries()) near(v, places[0][i], "place " + i, 1e-6);
  // Those that an operation puts between the old ones are rounded: in another format the object would need a new shader.
  saved = plan([{ op: "roughen" }]); show(copies[0].asset, saved); draw(whole.scene);
  const { uv } = whole.mesh.geometry.attributes;
  assert.deepEqual([uv.count > wide.length / 2, uv.array.constructor], [true, Uint16Array]);
});

/** Node reads no pictures. This stands in for what does, and `open` lets the ones that wait go on. */
function reader() {
  const waiting: (() => void)[] = [], g = globalThis as any, was = g.createImageBitmap;
  g.createImageBitmap = (blob: Blob) => new Promise((done, fail) => waiting.push(() => blob.size > 100 ? done({ width: 64, height: 64, size: blob.size, close() {} }) : fail(new Error("broken"))));
  return { waiting, open: async () => { for (const go of waiting.splice(0)) go(); await new Promise(r => setTimeout(r)); }, end: () => { g.createImageBitmap = was; } };
}

test("a new picture goes on once it has been read, together with its shape, and undo gives the game's own back", async () => {
  const bare = elsewhere(bytesOf("rock"), () => ({ rest: [] })), blue = checks([30, 60, 220], [10, 20, 120]), red = checks([220, 30, 30], [120, 10, 10]), pictures = reader();
  try {
    const { scene, mesh, root } = await game("rock", undefined, bare), second = root.clone(), { geometry, material } = mesh, { asset } = copies[0];
    scene.add(root, second); draw(scene);
    assert.ok(!geometry.attributes.uv && !material.map);
    const back = dressed(elsewhere(bytesOf("rock"), p => roofed(p)), { Rock: { color: { bytes: blue, sampler: { wrapS: 33071, magFilter: 9728 } }, shine: red, bumps: { bytes: red, scale: 0.5 }, glow: blue } });
    saved = replaced(bare, back);
    const change = show(asset, saved);
    draw(scene, saved, () => assert.deepEqual([change.late > 0, mesh.geometry === geometry, mesh.material === material], [true, true, true], "as before until the picture is there"));
    assert.equal(pictures.waiting.length, 2, "each picture is read once");
    await pictures.open();
    draw(scene, saved, () => {
      const m = mesh.material, b = second.getObjectByProperty("isMesh", true);
      assert.equal(b.material, m);
      assert.deepEqual([mesh.geometry.attributes.uv.count, m.map.colorSpace, m.map.flipY, m.map.wrapS, m.map.magFilter, m.normalMap.colorSpace, m.normalScale.toArray(), m.emissiveMap.colorSpace], [mesh.geometry.attributes.position.count, "srgb", false, THREE.ClampToEdgeWrapping, THREE.NearestFilter, "", [0.5, -0.5], "srgb"]);
      assert.deepEqual([m.roughnessMap === m.metalnessMap, m.map.source === m.emissiveMap.source, m.roughnessMap.source === m.normalMap.source, m.map === m.emissiveMap], [true, true, true, false]);
    });
    assert.deepEqual([mesh.material, material.map, material.normalMap], [material, null, null], "nothing is written to the game's material");
    saved = []; show(asset, []); draw(scene, [], () => assert.deepEqual([mesh.geometry === geometry, mesh.material === material], [true, true]));
    // Known by now, so it is there at once.
    saved = replaced(bare, back); assert.equal(show(asset, saved).late > 0, true, "another file");
    await pictures.open(); draw(scene);
    show(asset, []); assert.equal(show(asset, saved).late, 0);
    draw(scene, saved, () => assert.ok(mesh.material.map.image.size));
    // A picture that the game puts on later is the game's business.
    const own = new THREE.Texture(); material.map = own; material.needsUpdate = true;
    draw(scene, saved, () => assert.equal(mesh.material.map, own));
  } finally { pictures.end(); }
});

test("a picture that can't be read does not keep the shape from showing", async () => {
  const rock = bytesOf("rock"), pictures = reader();
  try {
    const { scene, mesh } = await game("rock"), { geometry } = mesh, { asset } = copies[0];
    scene.add(mesh); draw(scene);
    saved = replaced(rock, dressed(elsewhere(rock, p => roofed(p)), { Rock: { color: Uint8Array.of(1, 2, 3) } })); show(asset, saved);
    draw(scene); assert.equal(mesh.geometry, geometry);
    await pictures.open(); draw(scene);
    assert.notEqual(mesh.geometry, geometry);
    draw(scene, saved, () => assert.equal(mesh.material.map, null));
    assert.match(show(asset, saved).notes.join(), /The picture for Rock's colour can't be read here/);
  } finally { pictures.end(); }
});

test("an object with many new pictures shows once they are all there, and each is read once", async () => {
  const bytes = bytesOf("lantern"), names = loadModel(bytes).parts.map(p => p.name), pictures = reader();
  let n = 0, frames = 0, reads = 0;
  const one = () => checks([n++ * 9 + 20, 30, 30], [30, 30, 220], 16), all = Object.fromEntries(names.map(name => [name, { color: one(), shine: one(), bumps: one(), shade: one() }]));
  try {
    const steps = replaced(bytes, dressed(bytes, all)), { scene, root, mesh } = await game("lantern", steps);
    scene.add(root);
    // As a build has it: what nobody shows is freed at the start of every frame. They come three at a time.
    for (let seen = false; !seen; frames++) {
      assert.ok(frames < 20, `nothing to see after ${frames} frames and ${reads} pictures`);
      begin(); if (swapper.untidy) swapper.tidy();
      picture(scene, steps, () => { seen = !!mesh.material.map; });
      const some = pictures.waiting.splice(0, 3); reads += some.length;
      for (const go of some) go();
      await new Promise(r => setTimeout(r));
    }
    assert.deepEqual([n, reads], [16, 16]);
  } finally { pictures.end(); }
});

test("a file comes to the game with the new pictures of its edit read, so that they are there if it draws only once", async () => {
  const rock = bytesOf("rock"), pictures = reader(), red = checks([220, 30, 30], [120, 10, 10]), blue = checks([30, 60, 220], [10, 20, 120]);
  try {
    // The first one is covered by the second.
    const first = replaced(rock, dressed(rock, { Rock: { color: red } })), steps = [...first, ...replaced(rock, dressed(rock, { Rock: { color: blue } })).map(s => ({ ...s, id: "replace2" }))];
    swapper.saved = (key: string) => key === "assets/rock.glb" ? steps : undefined;
    let there = false;
    const loading = game("rock", steps).then(g => { there = true; return g; });
    for (let i = 0; i < 100 && !there && !pictures.waiting.length; i++) await new Promise(r => setTimeout(r));
    assert.deepEqual([there, pictures.waiting.length], [false, 1]);
    await pictures.open();
    const { scene, mesh } = await loading;
    scene.add(mesh);
    draw(scene, steps, () => assert.equal(mesh.material.map.image.size, blue.length));
    // One that can't be read holds nothing up.
    swapper.saved = () => replaced(rock, dressed(rock, { Rock: { color: Uint8Array.of(1, 2, 3) } }));
    const other = game("rock");
    for (let i = 0; i < 100 && !pictures.waiting.length; i++) await new Promise(r => setTimeout(r));
    await pictures.open();
    assert.ok((await other).mesh);
    // The second copy has an edit of its own. The game draws it only once, a while after the first.
    const green = checks([40, 200, 60], [20, 90, 30]), late = replaced(rock, dressed(rock, { Rock: { color: green } }), ["rock#2"]);
    swapper.saved = () => late;
    const two = game("rock", late);
    for (let i = 0; i < 100 && !pictures.waiting.length; i++) await new Promise(r => setTimeout(r));
    await pictures.open();
    const world = await two, second = world.mesh.clone(), bag = new THREE.Scene().add(second);
    world.scene.add(world.mesh);
    for (let i = 0; i < 3; i++) { draw(world.scene); swapper.tidy(); }
    draw(bag, late, () => assert.equal(second.material.map?.image.size, green.length));
  } finally { pictures.end(); swapper.saved = () => undefined; }
});

test("a new picture repeats, moves and is filtered as the game does it with the old one", async () => {
  const pictures = reader(), old = checks([200, 120, 40], [160, 90, 30]), blue = checks([30, 60, 220], [10, 20, 120]), bumps = checks([128, 128, 255], [148, 128, 240]);
  const wood = dressed(bytesOf("rock"), { Rock: { color: old } }), painted = dressed(bytesOf("rock"), { Rock: { color: blue, bumps } }), loaded = async () => { const load = game("rock", undefined, wood); while (!pictures.waiting.length) await new Promise(r => setTimeout(r)); await pictures.open(); return load; };
  try {
    const { scene, mesh } = await loaded(), { map } = mesh.material, second = mesh.clone(), place = ({ repeat, offset, rotation, wrapS }: any) => [...repeat.toArray(), ...offset.toArray(), rotation, wrapS];
    // Another copy has the picture in a way of its own.
    second.material = mesh.material.clone(); second.material.map = map.clone();
    scene.add(mesh, second); map.repeat.set(4, 4); map.magFilter = THREE.NearestFilter; second.material.map.offset.set(0.5, 0);
    draw(scene);
    saved = replaced(wood, painted); show(copies[0].asset, saved); await pictures.open(); draw(scene);
    const look = (u: number, what: string) => draw(scene, saved, () => {
      const [a, b] = [mesh, second].map(m => m.material);
      assert.deepEqual([a.map.image.size, b.map.image.size, a.map.source === b.map.source, a.map.magFilter, b.map.magFilter], [blue.length, blue.length, true, THREE.NearestFilter, THREE.LinearFilter], what);
      assert.deepEqual([a.map, a.normalMap, b.map].map(place), [[4, 4, u, 0, 0, map.wrapS], [4, 4, u, 0, 0, map.wrapS], [1, 1, 0.5, 0, 0, map.wrapS]], what);
    });
    look(0, "as the game has set it");
    map.offset.x = 0.25; look(0.25, "and as it goes on");
    map.wrapS = THREE.ClampToEdgeWrapping; map.rotation = 1; draw(scene, saved, () => assert.deepEqual(place(mesh.material.map), place(map)));
    // three.js takes note of another filter when there is a new version, as the game knows. One that only has other dots is none.
    const versions: number[] = [], note = () => { draw(scene, saved, () => versions.push(mesh.material.map.version)); map.needsUpdate = true; };
    note(); map.magFilter = THREE.LinearFilter; note(); note();
    assert.deepEqual(versions.map(v => v - versions[0]), [0, 1, 1]);
    map.magFilter = THREE.NearestFilter;
    // On a surface with places of its own it lies as in the other program, but the game's dots stay sharp.
    saved = replaced(wood, dressed(elsewhere(bytesOf("rock"), p => ({ ...roofed(p), rest: p.rest.map(r => ({ ...r, array: roofed(p).rest![0].array.map(v => 1 - v) })) })), { Rock: { color: blue } })); show(copies[0].asset, saved); await pictures.open(); draw(scene);
    draw(scene, saved, () => assert.deepEqual([place(mesh.material.map), mesh.material.map.magFilter], [[1, 1, 0, 0, 0, THREE.RepeatWrapping], THREE.NearestFilter]));
  } finally { pictures.end(); }
});

test("a new picture shows with a three.js whose textures have an image of their own", async () => {
  const rock = bytesOf("rock"), pictures = reader(), proto = THREE.Texture.prototype, names = ["source", "image", "needsUpdate"], own = names.map(n => Object.getOwnPropertyDescriptor(proto, n));
  const { scene, mesh } = await game("rock");
  scene.add(mesh); draw(scene);
  // As it was before r138.
  Object.defineProperties(proto, { source: { configurable: true, get: () => undefined, set() {} }, image: { configurable: true, writable: true, value: undefined }, needsUpdate: { configurable: true, set(this: any) { this.version++; } } });
  try {
    saved = replaced(rock, dressed(elsewhere(rock, p => roofed(p)), { Rock: { color: checks([220, 30, 30], [30, 30, 220]) } })); show(copies[0].asset, saved);
    await pictures.open(); draw(scene);
    draw(scene, saved, () => assert.ok(mesh.material.map.image.size && mesh.material.map.version));
  } finally { pictures.end(); for (const [i, n] of names.entries()) if (own[i]) Object.defineProperty(proto, n, own[i]); else delete proto[n]; }
});

test("paint on a new picture takes the place of its hue, not of the old one's", async () => {
  const wood = dressed(bytesOf("rock"), { Rock: { color: checks([200, 120, 40], [160, 90, 30]) } }), pictures = reader();
  try {
    const load = game("rock", undefined, elsewhere(bytesOf("rock"))), { scene, mesh } = await load, { asset } = copies[0], source = loadModel(elsewhere(bytesOf("rock")));
    scene.add(mesh); draw(scene);
    const steps = replaced(elsewhere(bytesOf("rock")), wood);
    saved = applyPlan(steps, { add: [{ op: "recolor", color: "#2040e0", where: "top" }] }, source.parts.map(p => p.name)); show(asset, saved);
    await pictures.open(); draw(scene);
    draw(scene, saved, () => assert.ok(mesh.geometry.attributes.editPaint && mesh.material.map && mesh.material.colorNode, "the shader reads what is paint"));
  } finally { pictures.end(); }
});

test("a field of instances stays in the picture when their shape grows to one side", async () => {
  const rock = bytesOf("rock"), { scene, mesh } = await game("rock"), field = new THREE.InstancedMesh(mesh.geometry, mesh.material, 3), at = new THREE.Matrix4(), v = new THREE.Vector3();
  for (let i = 0; i < 3; i++) field.setMatrixAt(i, at.makeTranslation(i * 2, 0, 0));
  scene.add(field); draw(scene);
  // three.js measures it once, at the first picture.
  field.computeBoundingSphere();
  saved = replaced(rock, elsewhere(rock, p => ({ position: p.position.map((n, i) => i % 3 === 1 && n < 0.3 ? n - 1.6 : n) }))); show(copies[0].asset, saved); draw(scene);
  const { position } = field.geometry.attributes;
  for (let i = 0; i < 3; i++) { field.getMatrixAt(i, at); for (let k = 0; k < position.count; k++) assert.ok(field.boundingSphere.distanceToPoint(v.fromBufferAttribute(position, k).applyMatrix4(at)) < 1e-4, `vertex ${k} of instance ${i}`); }
});

test("colliders follow a change of the faces alone, and a shape that becomes flat", async () => {
  // Four corners, not in one plane. Which two are connected decides where the ground is.
  const quad = (index: number[]) => elsewhere(bytesOf("rock"), () => ({ position: Float32Array.of(-2, 0, -2, -2, 1, 2, 2, 0, 2, 2, 1, -2), normal: Float32Array.of(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0), index: Uint32Array.from(index), rest: [], color: undefined }));
  const valley = quad([0, 1, 2, 0, 2, 3]), hill = quad([0, 1, 3, 1, 2, 3]);
  for (const late of [false, true]) {
    const { R, world, frame } = await physics(), { root, scene, mesh } = await game("rock", undefined, valley), { asset } = tracker.tag(mesh), make = () => world.createCollider(R.ColliderDesc.trimesh(mesh.geometry.attributes.position.array.slice(), Uint32Array.from(mesh.geometry.index.array)));
    let ground = late ? undefined : make();
    scene.add(root); for (let i = 0; i < 4; i++) frame(scene);
    saved = replaced(valley, hill); show(asset, saved);
    ground ??= make();
    for (let i = 0; i < 4; i++) frame(scene);
    world.step();
    assert.deepEqual([...ground!.shape.indices], [...mesh.geometry.index.array], late ? "made after the edit" : "made before the edit");
    swapper.onShape = () => {};
  }
  const rock = bytesOf("rock"), { R, world, frame } = await physics(), { root, scene, mesh } = await game("rock"), { asset } = tracker.tag(mesh);
  scene.add(root);
  const box = new THREE.Box3().setFromObject(mesh, true), size = box.getSize(new THREE.Vector3()), m = box.getCenter(new THREE.Vector3()), c = world.createCollider(R.ColliderDesc.cuboid(size.x / 2, size.y / 2, size.z / 2).setTranslation(m.x, m.y, m.z));
  for (let i = 0; i < 4; i++) frame(scene);
  saved = replaced(rock, elsewhere(rock, p => ({ position: p.position.map((v, i) => i % 3 === 1 ? 0.02 + v * 1e-4 : v), normal: p.normal.map((_, i) => i % 3 === 1 ? 1 : 0) }))); show(asset, saved); world.step();
  const top = c.translation().y + c.halfExtents().y;
  assert.ok(Math.abs(top - new THREE.Box3().setFromObject(mesh, true).max.y) < 0.01 && c.halfExtents().y > 0, `the box ends at ${top}`);
  // Back from flat, it is as high as it was.
  saved = []; show(asset, []); world.step();
  near(c.halfExtents().y, size.y / 2, "undone"); near(c.translation().y, m.y, "undone, its place");
  swapper.onShape = () => {};
});

test("every instance and every object in one file has its own collider", async () => {
  const { R, world, height, frame } = await physics(), { root, scene, mesh } = await game("rock", []), { asset } = tracker.tag(mesh), { geometry } = mesh;
  const many = new THREE.InstancedMesh(geometry, mesh.material, 5), points = geometry.attributes.position.array.slice(), hulls = Array.from({ length: 5 }, (_, i) => { many.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i * 4, 0, 0)); return world.createCollider(R.ColliderDesc.convexHull(points).setTranslation(i * 4, 0, 0)); });
  void root; scene.add(many); frame(scene);
  const was = height(hulls[0]);
  saved = TALL; show(asset, TALL); world.step();
  for (const [i, c] of hulls.entries()) near(height(c), was * 2, `instance ${i}`, 0.01);
  const kit = await game("lantern", []), parts = ["Base", "Post", "Lamp", "Cap"].map(n => kit.root.getObjectByName(n)); kit.scene.add(kit.root);
  parts.forEach((m, i) => { m.position.x = i * 4; }); kit.scene.updateMatrixWorld(true);
  const boxes = parts.map(m => { const b = new THREE.Box3().setFromObject(m), s = b.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3()); return world.createCollider(R.ColliderDesc.cuboid(s.x / 2, s.y / 2, s.z / 2).setTranslation(c.x, c.y, c.z)); });
  frame(kit.scene);
  const post = tall(parts[1]);
  saved = applyPlan([], { add: [{ op: "scale", height: 1.5, part: "Post" }] }, ["Base", "Post", "Lamp", "Cap"]); show(tracker.tag(parts[1]).asset, saved); world.step();
  near(tall(parts[1]), post * 1.5, "the post on screen");
  parts.forEach((m, i) => near(height(boxes[i]), tall(m), m.name));
  swapper.onShape = () => {};
});

/** A game with physics and one file. Every object of it stands on a body that doesn't move. */
async function level(name = "crate") {
  const { R, world, frame } = await physics(), { root, scene, mesh } = await game(name), size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()), { asset } = tracker.tag(mesh);
  const collider = (desc: any, x = 0) => world.createCollider(desc, world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(x, 0, 0)));
  /** A box as large as the object, or `by` times that. */
  const box = (by = 1) => R.ColliderDesc.cuboid(size.x / 2 * by, size.y / 2 * by, size.z / 2 * by).setTranslation(0, size.y / 2, 0);
  const put = (x: number) => { const o = root.clone(); o.position.x = x; scene.add(o); return o; };
  return {
    R, world, scene, root, mesh, size, asset, collider, box, put, spawn: (x: number) => ({ o: put(x), c: collider(box(), x) }),
    edit: (add: Plan["add"], on?: string[]) => { saved = plan(add, on); show(asset, saved); world.step(); },
    undo: () => { saved = []; show(asset, []); world.step(); },
    run: (frames = 4) => { for (let i = 0; i < frames; i++) { frame(scene); world.step(); } },
  };
}
const idOf = (o: any): string => tracker.tag(o.getObjectByProperty("isMesh", true)).copy.id;
/** A box has the size and place of what is on screen. */
function fits({ o, c }: { o: any; c: any }, what: string) {
  const b = new THREE.Box3().setFromObject(o, true), h = c.halfExtents(), t = c.translation();
  for (const n of ["x", "y", "z"] as const) { near(t[n] - h[n], b.min[n], `${what}, from ${n}`); near(t[n] + h[n], b.max[n], `${what}, to ${n}`); }
}
const HIGH: Plan["add"] = [{ op: "scale", height: 1.5 }];

test("a collider that the game removes at once does its world no harm", async () => {
  const { R, world, spawn, edit, run } = await level(), crate = spawn(0);
  run(); edit(HIGH);
  for (let i = 0; i < 5; i++) {
    const bullet = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(0, 1, 3));
    world.createCollider(R.ColliderDesc.ball(0.05), bullet); run(1); world.removeRigidBody(bullet); run(2);
  }
  fits(crate, "the crate");
});

test("somebody who stands among instances, or at one part of a level, keeps the shape the game gave them", async () => {
  const { scene, mesh, collider, box, edit, run } = await level(), field = new THREE.InstancedMesh(mesh.geometry, mesh.material, 5);
  for (let i = 0; i < 5; i++) field.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i * 2, 0, 0).multiply(mesh.matrixWorld));
  scene.add(field);
  const player = collider(box(0.8), 4), { y } = player.halfExtents();
  run(); edit(HIGH); run();
  near(player.halfExtents().y, y, "among instances");
  const kit = await level("lantern"), post = kit.root.getObjectByName("Post"), b = new THREE.Box3().setFromObject(post), h = b.getSize(new THREE.Vector3()).multiplyScalar(0.4), m = b.getCenter(new THREE.Vector3());
  kit.scene.add(kit.root);
  const enemy = kit.collider(kit.R.ColliderDesc.cuboid(h.x, h.y, h.z).setTranslation(m.x, m.y, m.z));
  kit.run(); saved = applyPlan([], { add: [{ op: "scale", height: 1.5, part: "Post" }] }, ["Base", "Post", "Lamp", "Cap"]); show(kit.asset, saved); kit.run();
  near(enemy.halfExtents().y, h.y, "at a part");
  swapper.onShape = () => {};
});

test("an edited collider stays where the game puts it", async () => {
  const { spawn, size, edit, undo, run } = await level(), hero = spawn(0), door = spawn(5);
  const stand = (by: number) => { hero.o.scale.y = by; hero.c.setHalfExtents({ x: size.x / 2, y: size.y / 2 * by, z: size.z / 2 }); hero.c.setTranslationWrtParent({ x: 0, y: size.y / 2 * by, z: 0 }); };
  run(); edit(HIGH); run();
  for (const [by, what] of [[0.5, "ducks"], [1, "stands"], [0.5, "ducks again"]] as const) { stand(by); run(); fits(hero, what); }
  door.o.position.x = 8; door.c.setTranslationWrtParent({ x: 3, y: size.y / 2, z: 0 }); run(); fits(door, "open");
  undo(); run(); fits(hero, "undone"); fits(door, "still open");
});

test("the collider of an object that is moved right after it was made stays on its body", async () => {
  const { R, world, spawn, put, box, edit, run } = await level();
  spawn(0); run(); edit(HIGH);
  const body = world.createRigidBody(R.RigidBodyDesc.dynamic()), c = world.createCollider(box(), body), o = put(8);
  body.setTranslation({ x: 8, y: 0, z: 0 }, true); run(); fits({ o, c }, "a new crate");
});

test("other things that come to an edited object keep the sizes the game gave them", async () => {
  const { R, world, scene, spawn, collider, box, size, edit, run } = await level(), crate = spawn(0);
  spawn(6); run(); edit(HIGH);
  const shield = collider(R.ColliderDesc.ball(0.6).setTranslation(0, size.y / 2, 0).setSensor(true), 6); run();
  near(shield.radius(), 0.6, "an area around it");
  scene.remove(crate.o); world.removeRigidBody(crate.c.parent());
  const chest = collider(box(0.8)); run();
  near(chest.halfExtents().y, size.y * 0.4, "a chest where a crate was"); near(chest.translation().y, size.y / 2, "its place");
});

test("an edited capsule crouches and stands up again as often as the game likes", async () => {
  const { R, put, collider, size, edit, undo, run } = await level(), radius = 0.3, half = size.y / 2 - radius;
  put(0);
  const c = collider(R.ColliderDesc.capsule(half, radius).setTranslation(0, size.y / 2, 0));
  run(); edit([{ op: "scale", width: 1.2 }]); run();
  const wide = c.radius(), high = c.halfHeight();
  near(wide, radius * 1.2, "wider");
  for (let i = 0; i < 4; i++) { c.setHalfHeight(half / 2); run(); near(c.radius(), wide, "as wide when low"); c.setHalfHeight(half); run(); near(c.halfHeight(), high, "stands"); }
  undo(); near(c.radius(), radius, "the game's radius", 1e-5); near(c.halfHeight(), half, "the game's height", 1e-5);
});

test("a collider that is resized a frame before its object ends up as large as that", async () => {
  const { spawn, size, edit, run } = await level(), hero = spawn(0);
  run(); edit(HIGH); run();
  for (const by of [0.5, 1]) {
    hero.c.setHalfExtents({ x: size.x / 2, y: size.y / 2 * by, z: size.z / 2 }); hero.c.setTranslationWrtParent({ x: 0, y: size.y / 2 * by, z: 0 });
    run(1); hero.o.scale.y = by; run(); fits(hero, `${by} times as tall`);
  }
});

test("a file that is in no scene has no part in what stands at its place", async () => {
  const { R, spawn, collider, size, edit, run } = await level(), player = collider(R.ColliderDesc.ball(0.5).setTranslation(0, size.y / 2, 0));
  spawn(6); run(); edit(HIGH); run();
  near(player.radius(), 0.5, "its size"); near(player.translation().y, size.y / 2, "its place");
});

test("objects that waited in one place have a collider each", async () => {
  const { spawn, edit, run } = await level(), pool = Array.from({ length: 4 }, () => spawn(0));
  run(); edit(HIGH); run();
  for (const [i, { o, c }] of pool.entries()) { o.position.x = i * 4; c.parent().setTranslation({ x: i * 4, y: 0, z: 0 }, true); }
  run(); edit([{ op: "scale", height: 2 }], [idOf(pool[1].o)]); run();
  for (const [i, one] of pool.entries()) fits(one, `crate ${i}`);
});

test("objects of a new round get their own edit, not that of what was removed", async () => {
  const { world, scene, spawn, edit, run } = await level(), first = [0, 4, 8].map(spawn);
  run(); edit([{ op: "scale", width: 1.4 }]); run();
  saved = applyPlan(saved!, { add: HIGH }, ["Box", "Lid"], { on: [idOf(first[0].o)] }); show(tracker.tag(first[0].o.getObjectByProperty("isMesh", true)).asset, saved); run();
  for (const { o, c } of first) { scene.remove(o); world.removeRigidBody(c.parent()); }
  const second = [8, 0, 4].map(spawn); run();
  for (const [i, one] of second.entries()) fits(one, `crate ${i}`);
});

test("a bullet does not make the tool look at a whole forest again", async () => {
  const { R, scene, mesh, collider, edit, run } = await level(), forest = new THREE.InstancedMesh(mesh.geometry, mesh.material, 500);
  for (let i = 0; i < 500; i++) forest.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i * 2, 0, 0));
  scene.add(forest); run(); edit(HIGH); run();
  let looks = 0;
  forest.getMatrixAt = function (i: number, m: any) { looks++; return THREE.InstancedMesh.prototype.getMatrixAt.call(this, i, m); };
  for (let i = 0; i < 20; i++) { collider(R.ColliderDesc.ball(0.05), i); run(1); }
  assert.ok(looks <= 500, `${looks} looks at 500 trees`);
});

test("the next copy of an object that was made much larger is as large", async () => {
  const { spawn, edit, run } = await level(); spawn(0); run(); edit([{ op: "scale", size: 4 }]);
  const next = spawn(12); run(); fits(next, "the next one");
  swapper.onShape = () => {};
});

test("a value that the edit leaves alone can change without the edit being made again", async () => {
  const { gltf, scene, mesh } = await game("rock", []), { asset } = tracker.tag(mesh), { geometry } = mesh; geometry.boundingSphere = null; scene.add(gltf.scene); draw(scene);
  saved = plan([...HIGH, { op: "recolor", color: "#208040" }]); show(asset, saved); draw(scene);
  const edited = mesh.geometry;
  assert.notEqual(edited, geometry);
  assert.equal(geometry.boundingSphere, null, "the game's own shape is only read");
  for (let i = 1; i < 6; i++) { mesh.material.emissiveIntensity = 1 + i / 10; for (let j = 0; j < 60; j++) draw(scene); assert.equal(mesh.geometry, edited, `after ${i} changes`); }
});

test("a saved edit waits for the shape that it was made for", async () => {
  const { scene, mesh } = await game("rock", TALL), { asset } = tracker.tag(mesh), grown = mesh.geometry, high = top(mesh), young = new THREE.ConeGeometry(0.1, 0.2);
  mesh.geometry = young; scene.add(mesh);
  draw(scene); draw(scene);
  assert.deepEqual([mesh.geometry, [...swapper.unfit.keys()]], [young, [asset]], "the panel can say so");
  mesh.geometry = grown; draw(scene);
  near(top(mesh), high * 2, "grown");
  assert.equal(swapper.unfit.size, 0);
  // One that never fits is not tried for ever.
  mesh.geometry = young; swapper.shown.clear();
  let tries = 0;
  for (let i = 0; i < 60; i++) { mesh.geometry = new THREE.ConeGeometry(0.1, 0.2); tries += swapper.disturbed().size; try { show(asset, TALL); } catch { /* It does not fit. */ } }
  assert.ok(tries <= 21, `${tries} tries`);
  swapper.unfit.clear();
});

test("bullets with a geometry each leave no edited shapes behind", async () => {
  const { root, scene, mesh } = await game("crate", TALL), { asset } = tracker.tag(mesh); scene.add(root); draw(scene);
  const meshes = tracker.meshes, alive = new Set<any>([mesh]);
  // What the game has let go of is gone at once here.
  tracker.meshes = function* () { yield* alive; };
  let most = 0;
  for (let i = 0; i < 700; i++) {
    const bullet = new THREE.Mesh(mesh.geometry.clone(), mesh.material); scene.add(bullet); alive.add(bullet); draw(scene);
    scene.remove(bullet); alive.delete(bullet); asset.copies = asset.copies.filter((c: any) => [...c.meshes.values()].some((r: any) => alive.has(r.deref())));
    most = Math.max(most, ...[...swapper.built.values()].map((b: any) => b.geometries.size));
  }
  tracker.meshes = meshes;
  assert.ok(most <= 256, `${most} shapes kept`);
});

test("copies in colours of their own share the edited shape, and lose nothing when one of them goes", async () => {
  const { scene, root, mesh } = await game("rock"), SNOW = plan([{ op: "cover", with: "snow", where: "top" }]);
  const rocks = [0.1, 0.4, 0.9].map(g => { const rock = mesh.clone(); rock.material = mesh.material.clone(); rock.material.color.setRGB(0.5, g, 0.2); return rock; });
  scene.add(root, ...rocks);
  draw(scene);
  const { asset } = copies[0];
  show(asset, SNOW);
  const buffers = (name: string) => new Set(rocks.map(r => r.geometry.attributes[name])).size;
  assert.deepEqual([buffers("position"), buffers("normal"), buffers("color"), new Set(rocks.map(r => r.geometry.index)).size], [1, 1, 3, 1]);
  // The shape is freed only with the last one that shows it.
  const [gone, stays] = rocks, lost = new Set<any>(), old = gone.geometry;
  old.addEventListener("dispose", () => { for (const a of [...Object.values(old.attributes), old.index]) lost.add(a); });
  swapper.free(old);
  assert.ok(lost.has(old.attributes.color) && !lost.has(old.attributes.position) && !lost.has(old.index), "only its own colours");
  assert.ok(old.attributes.position === stays.geometry.attributes.position && old.index === stays.geometry.index);
});

test("a dent in one object is not in the others that show the same edit", async () => {
  const make = () => new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4), new THREE.MeshStandardMaterial()), { scene } = await game("rock");
  const front = (m: any) => { const p = m.geometry.attributes.position; return Math.max(...Array.from({ length: p.count }, (_, i) => p.getZ(i))); };
  const cars = [make(), make()];
  scene.add(...cars);
  draw(scene);
  tracker.adoptMade(cars[0], () => saveMesh(cars[0]));
  const { asset } = tracker.tag(cars[0]).copy;
  show(asset, TALL);
  const { position } = cars[0].geometry.attributes;
  for (let i = 0; i < position.count; i++) if (position.getZ(i) > 1.5) position.setZ(i, 1.2);
  assert.deepEqual(cars.map(front).map(v => +v.toFixed(3)), [1.2, 2]);
  const late = make();
  saved = TALL;
  scene.add(late);
  draw(scene, TALL);
  near(front(late), 2, "a car that comes later");
  near(top(late), 1.5, "and it is as tall");
});

test("a picture or colours that the game sets after the edit give way to its paint too", async () => {
  const { scene, root, mesh } = await game("rock"), BLUE = plan([{ op: "recolor", color: "#0000ff" }]), trees = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 2);
  scene.add(root, trees);
  draw(scene);
  tracker.adoptMade(trees, () => saveMesh(trees));
  for (const { asset } of copies) show(asset, BLUE);
  const fades = () => { let out: any; draw(scene, BLUE, () => { out = [mesh, trees].map(o => [!!o.geometry.attributes.editPaint, !!o.material.colorNode?.isNode]); }); return out; };
  assert.deepEqual(fades(), [[false, false], [false, false]]);
  mesh.geometry.attributes.uv ?? mesh.geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(mesh.geometry.attributes.position.count * 2), 2));
  mesh.material.map = new THREE.DataTexture(new Uint8Array(64).fill(90), 4, 4);
  mesh.material.needsUpdate = true;
  trees.setColorAt(0, new THREE.Color(0x336611));
  assert.deepEqual(fades(), [[true, true], [true, true]]);
  // Once is enough.
  assert.equal(swapper.restless(time += 16).size, 0);
});

test("an object that the game never wants left out is not left out with an edit either", async () => {
  const { scene } = await game("rock"), grass = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.5).translate(0, 0.25, 0), new THREE.MeshStandardMaterial());
  grass.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
  scene.add(grass);
  draw(scene);
  tracker.adoptMade(grass, () => saveMesh(grass));
  show(tracker.tag(grass).copy.asset, TALL);
  near(top(grass), 1, "it is taller");
  assert.equal(grass.geometry.boundingSphere.radius, Infinity);
});

// ---------------------------------------------------------------------------------------------- what is drawn

/** Stands in for a renderer: it writes down what it is asked to do. */
class Fake extends (THREE.WebGPURenderer as { new(): any }) {}
const log: unknown[] = [], clock = new Clock(), stage = new Stage(clock);
const base = THREE.WebGPURenderer.prototype;
const state = new WeakMap<object, any>(), of = (r: any) => state.get(r) ?? state.set(r, { port: new THREE.Vector4(0, 0, 800, 600), cut: new THREE.Vector4(), cuts: false, target: null, face: 0, mip: 0, size: new THREE.Vector2(800, 600) }).get(r);
Object.assign(base, {
  render(this: any, scene: any) { scene.traverseVisible((o: any) => o.onBeforeRender()); const s = of(this); log.push([scene.name, s.port.toArray().join(), s.cuts, s.target?.name ?? "", s.face, scene.children.filter((c: any) => c.visible).length]); },
  clear(...what: boolean[]) { log.push(["clear", ...what]); },
  getViewport(v: any) { return v.copy(of(this).port); }, setViewport(...p: number[]) { of(this).port.set(...p); },
  getScissor(v: any) { return v.copy(of(this).cut); }, setScissor(...p: number[]) { of(this).cut.set(...p); },
  getScissorTest() { return of(this).cuts; }, setScissorTest(on: boolean) { of(this).cuts = on; }, getSize(v: any) { return v.copy(of(this).size); },
  getRenderTarget() { return of(this).target; }, setRenderTarget(t: any, face = 0, mip = 0) { Object.assign(of(this), { target: t, face, mip }); },
  getActiveCubeFace() { return of(this).face; }, getActiveMipmapLevel() { return of(this).mip; },
});
stage.install();
const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }) };
const fake = () => Object.defineProperties(Object.create(Fake.prototype), { autoClear: { value: true, writable: true }, domElement: { value: canvas } });

test("a paused picture repeats every draw as the game made it", () => {
  const r = fake(), world = new THREE.Scene(), map = new THREE.Scene(), camera = new THREE.PerspectiveCamera(), ball = new THREE.Mesh(), box = new THREE.Mesh();
  world.name = "world"; map.name = "map";
  world.add(ball, box);
  const frame = () => {
    r.autoClear = true; ball.visible = false; r.setRenderTarget({ name: "cube", textures: [] }, 3); r.render(world, camera); r.setRenderTarget(null); ball.visible = true;
    r.autoClear = false; r.clear(true, true, true); r.render(world, camera); r.clear(false, true, false);
    r.setScissorTest(true); r.setViewport(600, 0, 200, 200); r.render(map, camera); r.setScissorTest(false); r.setViewport(0, 0, 800, 600);
  };
  frame(); stage.newFrame(); log.length = 0;
  frame();
  const seen = log.splice(0), draws = stage.draws;
  stage.newFrame();
  stage.redraw();
  assert.deepEqual(log.splice(0), seen);
  assert.equal(stage.draws, draws + 3);
  assert.deepEqual([r.getViewport(new THREE.Vector4()).toArray(), r.getScissorTest(), r.getRenderTarget(), ball.visible], [[0, 0, 800, 600], false, null, true]);
  assert.equal(stage.view.scene, world);
  // The window has grown meanwhile.
  of(r).size.set(1600, 600);
  stage.redraw();
  assert.deepEqual(log.filter((l: any) => l[0] === "map").map((l: any) => l[1]), ["1200,0,400,200"]);
});

test("a render target of an older three.js, with one texture and no list, is drawn and looked through again", () => {
  const r = fake(), scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(), into = { name: "old", texture: new THREE.Texture() };
  scene.name = "old world";
  const frame = () => { r.setRenderTarget(into); r.render(scene, camera); r.setRenderTarget(null); r.render(scene, camera); };
  frame(); stage.newFrame(); frame(); stage.newFrame(); log.length = 0;
  assert.equal(stage.views().filter((v: any) => v.scene === scene).length, 2);
  stage.redraw();
  assert.deepEqual(log.splice(0).filter((l: any) => l[0] === "old world").map((l: any) => [l[0], l[3]]), [["old world", "old"], ["old world", ""]]);
});

test("a camera that the game places by its world matrix alone stays there", () => {
  const r = fake(), scene = new THREE.Scene(), seen: number[][] = [], rig = new THREE.Group(), eye = new THREE.PerspectiveCamera(), rides = new THREE.PerspectiveCamera(), ball = new THREE.Mesh();
  scene.add(ball, rig); rig.position.x = 7; rig.add(rides); rides.position.y = 2;
  ball.onBeforeRender = () => { seen.push(new THREE.Vector3().setFromMatrixPosition(now.matrixWorld).toArray()); };
  eye.matrixAutoUpdate = false;
  // As three.js had it until some time after r180.
  eye.updateWorldMatrix = function () { this.matrixWorld.copy(this.matrix); };
  eye.matrixWorld.setPosition(50, 2, 8);
  let now = eye;
  r.render(scene, eye);
  now = rides;
  r.render(scene, rides);
  assert.deepEqual(seen, [[50, 2, 8], [7, 2, 0]]);
  near(eye.matrixWorldInverse.elements[12], -50, "its inverse");
  stage.newFrame();
});

test("looking around leaves alone what the game keeps from picture to picture", () => {
  const r = fake(), world = new THREE.Scene(), step = new THREE.Scene(), camera = new THREE.PerspectiveCamera(), below = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  world.name = "snow"; step.name = "step"; camera.position.set(0, 2, 8); below.position.y = -5;
  world.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
  const target = (name: string) => ({ name, textures: [new THREE.Texture()] }), feet = target("feet"); let [a, b] = [target("a"), target("b")];
  const uniforms = { old: { value: null as any }, feet: { value: feet.textures[0] } }, quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ uniforms }));
  step.add(quad);
  const frame = () => { r.setRenderTarget(feet); r.render(world, below); uniforms.old.value = a.textures[0]; r.setRenderTarget(b); r.render(step, flat); [a, b] = [b, a]; r.setRenderTarget(null); r.render(world, camera); };
  for (let i = 0; i < 4; i++) { frame(); stage.newFrame(); }
  // The game goes on from the one that it has drawn last.
  const steps = () => { log.length = 0; stage.redraw(); return log.filter((l: any) => l[0] === "step" && l[3] === a.name).length; };
  assert.equal(steps(), 0, "in a plain pause");
  stage.look(); stage.looked();
  assert.equal(steps(), 0, "while the player looks around");
  stage.touch(world);
  assert.ok(steps() > 0, "an edit comes through");
  stage.free = undefined;
});

test("renderAsync() of a version where it draws by itself goes through render()", async () => {
  const { throughRender } = await load("../game/frames.ts"), did: string[] = [];
  class Old { _initialized = false; async init() { did.push("init"); this._initialized = true; } render(what: string) { did.push(what); } async renderAsync(what: string) { did.push("by itself " + what); } }
  class New { render(what: string) { did.push(what); } async renderAsync(what: string) { this.render("new " + what); } }
  const { renderAsync } = New.prototype;
  for (const c of [Old, New]) throughRender(c.prototype);
  const old = new Old();
  await old.renderAsync("a"); await old.renderAsync("b"); await new New().renderAsync("c");
  assert.deepEqual(did, ["init", "a", "b", "new c"]);
  assert.equal(New.prototype.renderAsync, renderAsync);
});

test("a game that runs by the real clock goes on from a long pause with an ordinary step", () => {
  const g = globalThis as any, { now: real } = performance, { requestAnimationFrame, setTimeout } = g;
  let at = 5000, frames: ((at: number) => void)[] = [], timers: { at: number; run: () => void }[] = [];
  Object.defineProperty(performance, "now", { value: () => at, configurable: true });
  Object.assign(g, { requestAnimationFrame: (f: (at: number) => void) => frames.push(f), setTimeout: (run: () => void, ms: number) => timers.push({ at: at + ms, run }) });
  try {
    const c = new Clock(), { game } = c, steps: number[] = [], dates: number[] = [], rang: number[] = [];
    let last = game.performance.now();
    const loop = (now: number) => { steps.push(now - last); last = now; dates.push(game.Date.now()); game.requestAnimationFrame(loop); };
    const run = (n: number) => { for (let i = 0; i < n; i++) { at += 16; for (const t of timers.splice(0)) if (t.at <= at) t.run(); else timers.push(t); for (const f of frames.splice(0)) f(at); } };
    game.requestAnimationFrame(loop);
    game.setTimeout(() => rang.push(game.performance.now()), 500);
    run(10);
    const played = steps.length, before = last;
    c.pause(); run(2000);
    assert.deepEqual([steps.length, game.performance.now() - before < 16, rang], [played, true, []], "32 seconds go by, and the game's clock stands");
    c.resume(); run(40);
    assert.ok(steps.length > played + 30 && Math.max(...steps) <= 17, `its longest step was ${Math.max(...steps)} ms`);
    assert.ok(dates.every((d, i) => !i || d - dates[i - 1] <= 18), "the date as well");
    assert.ok(rang.length === 1 && Math.abs(rang[0] - 5500) <= 20, `a timer of half a second rang after ${rang[0] - 5000} ms of the game`);
  } finally { Object.assign(g, { requestAnimationFrame, setTimeout }); Object.defineProperty(performance, "now", { value: real, configurable: true, writable: true }); }
});

test("a fault of the tool keeps no frame from the game", () => {
  const said: unknown[][] = [], { error } = console, { onDraw } = stage;
  console.error = (...what) => { said.push(what); };
  try {
    let frames: ((at: number) => void)[] = [];
    (globalThis as any).requestAnimationFrame = (f: (at: number) => void) => frames.push(f);
    const c = new Clock();
    let ran = 0;
    c.onFrame = () => { throw new Error("mine"); };
    const again = () => { ran++; c.game.requestAnimationFrame(again); };
    c.game.requestAnimationFrame(again);
    for (const at of [10, 20, 30]) { const now = frames; frames = []; for (const f of now) f(at); }
    assert.equal(ran, 3);
    stage.onDraw = () => { throw new Error("mine as well"); };
    const scene = new THREE.Scene(); scene.name = "still drawn";
    log.length = 0;
    fake().render(scene, new THREE.PerspectiveCamera());
    assert.equal((log[0] as any)[0], "still drawn");
    assert.equal(said.length, 2, "each is said once");
  } finally { console.error = error; stage.onDraw = onDraw; stage.newFrame(); }
});

test("a click goes to the scene drawn last that has something there", () => {
  const picker = new Picker(tracker, swapper), camera = new THREE.PerspectiveCamera(50, 4 / 3), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10);
  camera.position.z = 5; flat.position.z = 5;
  camera.updateMatrixWorld(); flat.updateMatrixWorld();
  const mesh = (scene: any, name: string, size: number, x = 0, material?: any) => { const m = new THREE.Mesh(new THREE.BoxGeometry(size, size, size + scene.children.length / 100), material); m.name = name; m.position.x = x; scene.add(m); m.updateMatrixWorld(); return m; };
  const world = new THREE.Scene(), hud = new THREE.Scene();
  mesh(world, "Crate", 2);
  mesh(hud, "Badge", 0.2, 0.9);
  mesh(hud, "Vignette", 2, 0, new THREE.MeshBasicMaterial({ transparent: true }));
  const view = (scene: any, camera: any, ...area: number[]) => ({ renderer: { domElement: canvas }, scene, camera, area: new THREE.Vector4(...area) });
  const at = (views: any[], x: number, y: number) => { for (const v of views) draw(v.scene); const p = picker.pick(views, x, y); return typeof p === "string" ? p : p.asset.name; };
  assert.equal(at([view(world, camera, 0, 0, 1, 1), view(hud, flat, 0, 0, 1, 1)], 400, 300), "Crate");
  assert.equal(at([view(world, camera, 0, 0, 1, 1), view(hud, flat, 0, 0, 1, 1)], 760, 300), "Badge");
  assert.match(at([view(world, camera, 0, 0, 1, 1)], 5, 5), /nothing here/);
  // A small map in the corner: the middle of the window is not its business.
  assert.equal(at([view(world, camera, 0, 0, 1, 1), view(hud, flat, 0.75, 0, 0.25, 0.25)], 400, 300), "Crate");
});

test("a click goes through a light beam to what is behind it, and to the beam when that is only the sky", () => {
  const picker = new Picker(tracker, swapper), camera = new THREE.PerspectiveCamera(50, 4 / 3), scene = new THREE.Scene();
  camera.position.z = 5; camera.updateMatrixWorld();
  const add = (name: string, shape: any, material: any, x = 0, z = 0) => { const m = new THREE.Mesh(shape, material); m.name = name; m.position.set(x, 0, z); scene.add(m); m.updateMatrixWorld(); return m; };
  const light = (more: object) => ({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, ...more });
  add("Island", new THREE.BoxGeometry(1, 1, 1.01), new THREE.MeshStandardMaterial());
  add("Sky", new THREE.SphereGeometry(50), new THREE.MeshBasicMaterial({ side: THREE.BackSide }));
  const beam = add("Beam", new THREE.BoxGeometry(4, 1, 0.1), new THREE.ShaderMaterial(light({})), 0, 1);
  const at = (x: number) => { draw(scene); const p = picker.pick([{ renderer: { domElement: canvas }, scene, camera, area: new THREE.Vector4(0, 0, 1, 1) }] as any, x, 300); return typeof p === "string" ? p : p.asset.name; };
  assert.deepEqual([at(400), at(560)], ["Island", "Beam"]);
  beam.material = new THREE.MeshBasicMaterial(light({ opacity: 0.2 }));
  assert.deepEqual([at(400), at(560)], ["Island", "Beam"]);
  // Bright enough to be the thing itself.
  beam.material = new THREE.MeshBasicMaterial(light({ opacity: 0.9 }));
  assert.equal(at(400), "Beam");
});

test("one of many instances is described as it stands", async () => {
  const { mesh, scene } = await game("rock"), many = new THREE.InstancedMesh(mesh.geometry, mesh.material, 2), picker = new Picker(tracker, swapper);
  many.setMatrixAt(0, new THREE.Matrix4());
  many.setMatrixAt(1, new THREE.Matrix4().makeRotationX(Math.PI).setPosition(10, 0, 0));
  scene.add(many);
  many.updateMatrixWorld();
  draw(scene);
  const camera = new THREE.PerspectiveCamera(), found = picker.along(new THREE.Raycaster(new THREE.Vector3(10, 10, 0), new THREE.Vector3(0, -1, 0)), { scene, camera });
  assert.deepEqual(found.place.up.map((v: number) => v + 0), [0, -1, 0]);
  assert.deepEqual([found.clicked.facing, found.clicked.together, found.clicked.copies], ["top", 2, 1]);
  assert.ok(found.clicked.height > 0.7);
});

test("the game's performance is the browser's own but for the time", () => {
  const { performance: mine } = new Clock().game, mark = mine.mark("here");
  assert.equal(mark.name, "here");
  assert.equal(mine.getEntriesByName("here").length, 1);
  assert.ok(mine.toJSON() && "timeOrigin" in mine);
  // Some games fill in what they think is missing. That must not reach the clock that everything else counts by.
  const before = performance.now;
  mine.now = () => 5;
  assert.equal(performance.now, before);
  assert.ok(Math.abs(mine.now() - performance.now()) < 1000);
  performance.clearMarks("here");
});

test("a worker made from the game's own text has the names that its source was given", async () => {
  const Real = Blob;
  try {
    reachWorkers();
    const text = await new Blob(["result = [typeof __live.performance.now(), __live.random() < 1, __live.Date === Date, typeof __live.setTimeout];"]).text();
    const { runInNewContext } = await import("node:vm"), there: Record<string, unknown> = { performance, setTimeout };
    assert.deepEqual([...runInNewContext(text, there)], ["number", true, true, "function"]);
    const plain = new Blob(["a", new Uint8Array([98])], { type: "text/plain" });
    assert.deepEqual([await plain.text(), plain.type, plain instanceof Blob, plain instanceof Real], ["ab", "text/plain", true, true]);
  } finally { globalThis.Blob = Real; }
});

test("a game that draws from a timer still has frames", () => {
  let frames: ((at: number) => void)[] = [];
  (globalThis as any).requestAnimationFrame = (f: (at: number) => void) => frames.push(f);
  const c = new Clock();
  let begun = 0;
  c.onFrame = () => { begun++; };
  c.drive();
  const tick = (at: number) => { const now = frames; frames = []; for (const f of now) f(at); };
  tick(10); tick(20);
  assert.deepEqual([begun, c.frames], [2, 0], "the tool gets every frame, the game's count stands still");
  let ran = 0;
  c.game.requestAnimationFrame(() => { ran++; });
  tick(30);
  assert.deepEqual([begun, c.frames, ran], [3, 1, 1]);
  c.frame(40); tick(40);
  assert.deepEqual([begun, c.frames], [4, 2], "one real frame counts once");
});

test("what the game goes on writing into its own buffers shows on a new shape too", async () => {
  // One corner moved, and everything else as it was.
  const bytes = bytesOf("rock"), { scene, mesh } = await game("rock", []), { asset } = tracker.tag(mesh), { uv, position } = mesh.geometry.attributes, dent = replaced(bytes, elsewhere(bytes, p => ({ position: p.position.map((v, i) => i === 1 ? v - 0.05 : v) })));
  mesh.geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(position.count * 3).fill(1), 3)); mesh.material.vertexColors = true;
  scene.add(mesh); draw(scene);
  saved = dent; show(asset, saved); draw(scene);
  assert.notEqual(mesh.geometry.attributes.position, position);
  assert.deepEqual([mesh.geometry.attributes.uv, mesh.geometry.attributes.color], [uv, mesh.geometry.attributes.color]);
  // Burnt while the edit is on. An undo does not heal it.
  const { color } = mesh.geometry.attributes;
  color.setXYZ(7, 0.1, 0.1, 0.1); color.needsUpdate = true;
  saved = []; show(asset, []); near(mesh.geometry.attributes.color.getX(7), 0.1, "burnt");
});

test("the game's own numbers, shape keys and formats come along to other vertices", async () => {
  const bytes = bytesOf("rock"), { scene, mesh } = await game("rock", []), { asset } = tracker.tag(mesh), { geometry } = mesh, { position, normal } = geometry.attributes, { count } = position, height = (i: number) => position.getY(i) / 2;
  // Colours that no material reads, and tangents, are only a place for numbers to the game's own shader.
  geometry.setAttribute("color", new THREE.BufferAttribute(Float32Array.from({ length: count * 3 }, (_, i) => height(i / 3 | 0)), 3));
  geometry.setAttribute("tangent", new THREE.BufferAttribute(Float32Array.from({ length: count * 4 }, (_, i) => height(i >> 2)), 4));
  geometry.setAttribute("wind", new THREE.Float16BufferAttribute(count, 1)); geometry.setAttribute("heat", new THREE.Uint8ClampedBufferAttribute(count, 1, true));
  for (let i = 0; i < count; i++) { geometry.attributes.wind.setX(i, height(i)); geometry.attributes.heat.setX(i, Math.max(0, height(i))); }
  geometry.morphAttributes.position = [new THREE.BufferAttribute(position.array.map((v: number) => v * 0.5), 3)]; geometry.morphTargetsRelative = false; mesh.updateMorphTargets();
  scene.add(mesh); draw(scene);
  // The same surface with its vertices in another order, and a roof on it.
  const turn = (a: Float32Array, size: number) => Float32Array.from(a, (_, i) => a[(count - 1 - (i / size | 0)) * size + i % size]);
  saved = replaced(bytes, elsewhere(bytes, p => roofed({ ...p, position: turn(p.position, 3), normal: turn(p.normal, 3), index: p.index.map(v => count - 1 - v), rest: p.rest.map(r => ({ ...r, array: turn(r.array, r.size) })) })));
  assert.deepEqual(show(asset, saved).notes, []);
  const { attributes: a, morphAttributes } = mesh.geometry;
  assert.equal(a.position.count, count + 6);
  assert.deepEqual([a.wind.array.constructor.name, a.heat.array.constructor.name], [geometry.attributes.wind.array.constructor.name, "Uint8ClampedArray"]);
  for (let i = 0; i < count; i++) {
    const o = count - 1 - i;
    near(a.color.getX(i), height(o), "colour", 0.01); near(a.tangent.getW(i), height(o), "tangent", 0.01); near(a.wind.getX(i), height(o), "wind", 0.01); near(a.heat.getX(i), Math.max(0, height(o)), "heat", 0.01);
    near(morphAttributes.position[0].getY(i), position.getY(o) * 0.5, "shape key", 0.01);
  }
  assert.ok([...morphAttributes.position[0].array].every(Number.isFinite) && morphAttributes.position[0].count === count + 6 && normal.count === count);
  saved = plan([{ op: "taper", top: 0.5 }]); show(asset, saved);
  assert.equal(mesh.geometry.morphAttributes.position[0].count, mesh.geometry.attributes.position.count, "and to those that an operation adds");
});

test("lines and points that the game has made from a shape follow it, and come back", async () => {
  const { scene, mesh } = await game("rock", []), { asset } = tracker.tag(mesh), was = mesh.geometry, tops = () => lines.map(l => { l.geometry.computeBoundingBox(); return l.geometry.boundingBox.max.y; });
  const lines = [new THREE.LineSegments(new THREE.EdgesGeometry(was, 20)), new THREE.LineSegments(new THREE.WireframeGeometry(was)), new THREE.Points(was)], own = lines.map(l => l.geometry), before = tops();
  mesh.add(lines[0]); scene.add(mesh, lines[1], lines[2]); draw(scene);
  for (const by of [2, 3]) { saved = plan([{ op: "scale", height: by }]); show(asset, saved); draw(scene); for (const [i, y] of tops().entries()) near(y, before[i] * by, `line ${i}, ${by} times as high`); }
  saved = []; show(asset, []);
  assert.deepEqual(lines.map(l => l.geometry), own);
});

test("a group is searched once for lines, however many meshes are in it", async () => {
  const { scene, mesh } = await game("rock", TALL), { children } = scene;
  let reads = 0;
  scene.add(...Array.from({ length: 200 }, () => mesh.clone()));
  Object.defineProperty(scene, "children", { get: () => { reads++; return children; } });
  draw(scene);
  assert.ok(children.every((m: any) => m.geometry !== mesh.geometry) && reads < 10, `${reads} times`);
});

test("the bounds of an animated object grow in its own units", async () => {
  for (const scale of [1, 0.01]) {
    const { gltf, scene } = await game("sprout", []), mesh = gltf.scene.getObjectByProperty("isSkinnedMesh", true), { asset } = tracker.tag(mesh);
    // The bones are not under it. Many files with people are made in this way.
    const rig = new THREE.Group(); rig.scale.setScalar(scale); mesh.parent.add(rig); rig.add(mesh); scene.add(gltf.scene); scene.updateMatrixWorld(true); mesh.computeBoundingSphere();
    draw(scene);
    const bytes = bytesOf("sprout"), model = loadModel(bytes);
    saved = replaced(bytes, saveModel(bytes, model, { ...model, parts: model.parts.map(p => ({ ...p, ...roofed(p, 1.5) })) })); show(asset, saved); draw(scene);
    assert.equal(mesh.geometry.index.count, model.parts[0].index.length + 6);
    const ball = mesh.boundingSphere.clone(), v = new THREE.Vector3();
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) assert.ok(ball.center.distanceTo(mesh.getVertexPosition(i, v)) <= ball.radius * 1.001, `scale ${scale}, vertex ${i}`);
  }
});

test("levels that are gone take their shapes along", async () => {
  const bytes = bytesOf("rock"), steps = replaced(bytes, elsewhere(bytes, p => roofed(p)));
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void, freed = new Set<number>();
  await game("rock", steps);
  for (let level = 0; level < 40; level++) {
    const scene = new THREE.Scene(), { scene: root } = await parse(bytes, Object.assign(new GLTFLoader(), { liveEditURL: "http://game/assets/rock.glb" })), mesh = root.getObjectByProperty("isMesh", true);
    scene.add(root); draw(scene); swapper.tidy();
    assert.equal(mesh.geometry.attributes.position.count, loadModel(bytes).parts[0].position.length / 3 + 6);
    mesh.geometry.addEventListener("dispose", () => { freed.add(level); });
    scene.clear(); copies = [];
    await new Promise(r => setTimeout(r)); gc();
  }
  assert.ok(freed.size >= 28, `${freed.size} of 40 are freed`);
});
