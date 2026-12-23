// The parts of the live editor that sit between the game and three.js, on real three.js objects but without a renderer:
// which mesh belongs to which asset, what an edit puts on it, and what a paused picture repeats.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPlan, type Plan, type Step } from "../src/edit-plan.ts";
import { bytesOf, run } from "./edit-samples.ts";

// The game's side is written for a browser, and its types are checked there (cli/live-edit/tsconfig.json).
Object.assign(globalThis, { self: globalThis, location: { href: "http://game/index.html" }, requestAnimationFrame: () => 0 });
const load = (name: string): Promise<any> => import(name);
const [{ Tracker, within }, { Swapper, fitAffine }, { Stage }, { Clock }, { Picker }, { Colliders }] = await Promise.all(["track", "swap", "stage", "clock", "pick", "physics"].map(n => load(`../live-edit/${n}.ts`)));
const THREE = await load("three/webgpu"), { GLTFLoader } = await load("three/addons/loaders/GLTFLoader.js"), rapier = await load("@dimforge/rapier3d-compat");

const tracker = new Tracker(), swapper = new Swapper(tracker);
tracker.install(Tracker.listen());
tracker.onLoaded = (m: any) => swapper.prepare(m);
let copies: any[] = [], saved: Step[] | undefined;
tracker.onCopy = (c: any) => { copies.push(c); if (saved) swapper.waiting.add(c); };

const parse = (bytes: Uint8Array | string, loader = new GLTFLoader()): Promise<any> => new Promise((done, fail) => loader.parse(typeof bytes === "string" ? bytes : bytes.slice().buffer, "", done, fail));
/** A game's scene with a freshly loaded file. `edits`: what an earlier session has left. */
async function game(name: string, edits?: Step[]) {
  copies = []; saved = edits; tracker.assets.clear(); swapper.shown.clear();
  const gltf = await parse(bytesOf(name), Object.assign(new GLTFLoader(), { liveEditURL: `http://game/assets/${name}.glb` })), scene = new THREE.Scene();
  return { gltf, scene, root: gltf.scene, mesh: gltf.scene.getObjectByProperty("isMesh", true) };
}
/** The game's time, which goes on with every frame. */
let time = 0;
/** What happens around the drawing of a scene. `seen`: what is on screen meanwhile. */
function draw(scene: any, steps = saved ?? [], seen = () => {}) {
  tracker.settle(scene);
  swapper.whiten(tracker.fresh());
  const assets = swapper.disturbed(time += 16);
  for (const c of swapper.waiting) if ([...c.meshes.values()].some((r: any) => within(r.deref(), scene))) { swapper.waiting.delete(c); assets.add(c.asset); }
  for (const a of assets) try { show(a, steps); } catch (e) { assert.match(String(e), /reshaped/); }
  swapper.wear();
  try { seen(); } finally { swapper.undress(); }
}
/** The colour a mesh is drawn with. */
const color = (mesh: any): string => swapper.materialOf(mesh).color.getHexString();
const show = (asset: any, steps: Step[]) => tracker.silently(() => { const c = swapper.prepareChange(asset, steps); c.show(); return c; });
const plan = (add: Plan["add"], on?: string[]) => applyPlan([], { add }, ["Rock", "Box", "Lid"], on ? { on } : {});
const top = (mesh: any) => { mesh.updateWorldMatrix(true, false); return new THREE.Box3().setFromObject(mesh, true).max.y; };
const near = (a: number, b: number, what: string, by = 1e-3) => assert.ok(Math.abs(a - b) < by, `${what}: ${a}, not ${b}`);
const TALL = plan([{ op: "scale", height: 2 }]);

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
  lamp.material.emissiveIntensity = light;
  draw(scene, saved, () => assert.equal(lamp.material.emissiveIntensity, 4));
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

test("the trimesh of flat ground follows an edit that raises it", async () => {
  await (rapier.default ?? rapier).init();
  const R = rapier.default ?? rapier, colliders = new Colliders();
  colliders.watch(R);
  const world = new R.World({ x: 0, y: -9.81, z: 0 }), geometry = new THREE.PlaneGeometry(20, 20, 40, 40).rotateX(-Math.PI / 2), mesh = new THREE.Mesh(geometry);
  world.createCollider(R.ColliderDesc.trimesh(geometry.attributes.position.array.slice(), Uint32Array.from(geometry.index.array)));
  const copy = { id: "ground#1", meshes: new Map([["0/0", new WeakRef(mesh)]]) }, raised = geometry.clone();
  for (let i = 0; i < raised.attributes.position.count; i++) raised.attributes.position.setY(i, Math.sin(i));
  mesh.geometry = raised;
  // A level that was played before: its world is gone.
  const old = new R.World({ x: 0, y: 0, z: 0 });
  old.createCollider(R.ColliderDesc.ball(1));
  old.free();
  assert.equal(colliders.follow([copy], new Map([[mesh, geometry]]), [copy]), 1);
  world.step();
  const shape = [...(world as any).colliders.getAll()][0].shape.vertices;
  near(shape[4], Math.sin(1), "a point of the collider");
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
    ball.visible = false; r.setRenderTarget({ name: "cube" }, 3); r.render(world, camera); r.setRenderTarget(null); ball.visible = true;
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
