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
/** What happens before a scene is drawn. Returns what the game could not be given. */
function draw(scene: any, steps = saved ?? []) {
  tracker.settle(scene);
  const assets = swapper.disturbed(tracker.fresh());
  for (const c of swapper.waiting) if ([...c.meshes.values()].some((r: any) => within(r.deref(), scene))) { swapper.waiting.delete(c); assets.add(c.asset); }
  for (const a of assets) show(a, steps);
  swapper.follow();
}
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
  for (let i = 0; i < 40; i++) { show(asset, plan([{ op: "scale", height: 1 + i / 20 }, { op: "finish", shine: i / 40 }], ["rock#2"])); swapper.tidy(); }
  assert.ok(swapper.clones.size <= 13, `${swapper.clones.size} materials kept`);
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
  assert.equal(mesh.material.color.getHexString(), "3050d0");
  near(top(mesh), high * 4, "edited and enlarged");
  show(copies[0].asset, []);
  assert.equal(mesh.material.color.getHexString(), "c08040");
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

test("a material that something else uses too, now or later, keeps its look", async () => {
  const { scene, root, mesh } = await game("rock"), was = mesh.material.color.getHexString(), { asset } = copies[0];
  scene.add(root);
  draw(scene);
  saved = plan([{ op: "recolor", color: "#ff0000" }]);
  show(asset, saved);
  const ball = new THREE.Mesh(new THREE.SphereGeometry(), mesh.material);
  scene.add(ball);
  draw(scene);
  assert.equal(ball.material.color.getHexString(), was);
  assert.equal(mesh.material.color.getHexString(), "ff0000");
  // What the game does to its material still reaches the edited rock.
  ball.material.opacity = 0.5; ball.material.emissive.set("#00ff00"); ball.material.emissiveIntensity = 7;
  draw(scene);
  assert.deepEqual([mesh.material.opacity, mesh.material.emissive.getHexString(), mesh.material.emissiveIntensity], [0.5, "00ff00", 7]);
  // The game gives the rock another material: the edit goes onto that one.
  mesh.material = new THREE.MeshStandardMaterial({ color: "#00ff00", metalness: 0.5 });
  draw(scene);
  assert.deepEqual([mesh.material.color.getHexString(), mesh.material.metalness], ["ff0000", 0.5]);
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
