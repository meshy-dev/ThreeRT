// What the live editor takes from the pictures a game draws: how a paused picture is repeated, which object is under a
// click, also on a screen in the world, and which number a copy gets. On real three.js objects, without a renderer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesOf } from "./edit-samples.ts";

// The game's side is written for a browser, and its types are checked there (cli/live-edit/tsconfig.json).
Object.assign(globalThis, { self: globalThis, location: { href: "http://game/index.html" }, requestAnimationFrame: () => 0 });
const load = (name: string): Promise<any> => import(name);
const [{ Tracker }, { Swapper }, { Stage }, { Clock }, { Picker }] = await Promise.all(["track", "swap", "stage", "clock", "pick"].map(n => load(`../live-edit/${n}.ts`)));
const THREE = await load("three/webgpu"), { texture, screenUV, uv, mix, color } = await load("three/tsl"), { GLTFLoader } = await load("three/addons/loaders/GLTFLoader.js");

const tracker = new Tracker(), swapper = new Swapper(tracker), clock = new Clock(), stage = new Stage(clock), picker = new Picker(tracker, swapper);
tracker.install(Tracker.listen());
let time = 0, log: unknown[] = [];
clock.now = () => time;

// ------------------------------------------------------------------------------------------------ a renderer that only notes

const state = new WeakMap<object, any>(), of = (r: any) => state.get(r) ?? state.set(r, { port: new THREE.Vector4(0, 0, 800, 600), cut: new THREE.Vector4(), cuts: false, target: null, face: 0, mip: 0, size: new THREE.Vector2(800, 600) }).get(r);
const name = (m: any) => m?.name ?? null;
Object.assign(THREE.WebGPURenderer.prototype, {
  render(this: any, root: any, camera: any) {
    const seen: string[] = [];
    root.updateMatrixWorld(); camera.updateMatrixWorld();
    root.traverseVisible((o: any) => { if (o.isMesh) { seen.push(`${o.name}:${name(o.material)}`); o.onBeforeRender(); } });
    log.push([root.name, name(of(this).target), seen.join(" "), camera.matrixWorld.elements.join(), camera.layers.mask, camera.projectionMatrix.elements.join(), name(root.overrideMaterial), root.background?.getHexString(), name(root.fog),
      this.toneMapping, this.getMRT(), this._clearColor.getHexString(), this.getClearAlpha()]);
  },
  clear(this: any) { log.push(["clear", this._clearColor.getHexString()]); },
  getViewport(v: any) { return v.copy(of(this).port); }, setViewport(...p: number[]) { of(this).port.set(...p); },
  getScissor(v: any) { return v.copy(of(this).cut); }, setScissor(...p: number[]) { of(this).cut.set(...p); },
  getScissorTest() { return of(this).cuts; }, setScissorTest(on: boolean) { of(this).cuts = on; }, getSize(v: any) { return v.copy(of(this).size); },
  getRenderTarget() { return of(this).target; }, setRenderTarget(t: any, face = 0, mip = 0) { Object.assign(of(this), { target: t, face, mip }); },
  getActiveCubeFace() { return of(this).face; }, getActiveMipmapLevel() { return of(this).mip; },
});
THREE.RenderPipeline.prototype.render = function (this: any) { this.passes(); };
stage.install();
const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }) };
const fake = () => Object.defineProperties(Object.create(THREE.WebGPURenderer.prototype), {
  autoClear: { value: true, writable: true }, toneMapping: { value: 0, writable: true }, domElement: { value: canvas }, _clearColor: { value: Object.assign(new THREE.Color(0), { a: 1 }), writable: true }, _mrt: { value: null, writable: true } });
const frame = (draws: () => void, ms = 16) => { time += ms; stage.newFrame(); draws(); };
/** A game that has drawn nothing worth keeping yet. */
const fresh = () => { const r = fake(); for (let i = 0; i < 3; i++) frame(() => r.clear(), 5000); stage.newFrame(); return r; };
const paint = (name: string, more = {}) => Object.assign(new THREE.MeshBasicMaterial(more), { name });
/** A box that is like no other, unless its size is the same. */
function thing(scene: any, name: string, x = 0, z = 0, size = 1, material: any = paint("own")) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(size, size, size), material);
  m.name = name; m.position.set(x, 0, z); scene.add(m);
  return m;
}
const world = (name = "world") => Object.assign(new THREE.Scene(), { name });
const eye = (z = 5) => { const c = new THREE.PerspectiveCamera(50, 4 / 3, 0.1, 100); c.position.z = z; return c; };

test("a paused picture has the camera, the materials and the settings of each draw", () => {
  const r = fresh(), scene = world(), bloom = world("bloom"), camera = eye(), rig = new THREE.Group().add(camera), ball = thing(scene, "ball"), box = thing(scene, "box", 2), lamp = thing(scene, "lamp", -2), black = paint("black"), own = ball.material;
  const target = Object.assign(new THREE.RenderTarget(8, 8), { name: "glow" }), page = new THREE.Mesh(), looks = [paint("blur"), paint("final")];
  page.name = "page"; bloom.add(new THREE.Mesh());
  scene.background = new THREE.Color("#204060");
  const sky = scene.background, fog = Object.assign(new THREE.Fog("#ffffff"), { name: "mist" });
  const draws = () => {
    // Everything that does not glow is black for one picture, seen from the same place.
    camera.position.set(0, 1, 5); rig.rotation.set(0.1, 0.2, 0.3, "YXZ"); camera.layers.set(0);
    ball.material = black; lamp.visible = false; scene.background = null; r.setClearColor("#000000", 0); r.setMRT("two"); r.setRenderTarget(target);
    r.render(scene, camera);
    ball.material = own; lamp.visible = true; scene.background = sky; r.setClearColor("#336699", 1); r.setMRT(null); r.setRenderTarget(null);
    r.toneMapping = 4; scene.fog = fog; r.render(scene, camera); scene.fog = null; r.toneMapping = 0;
    // The weapon in one's hand, with a lens of its own.
    camera.position.set(9, 9, 9); camera.rotation.set(0, 1, 0); camera.layers.set(1); camera.fov = 20; camera.updateProjectionMatrix(); scene.overrideMaterial = black;
    r.render(scene, camera);
    scene.overrideMaterial = null; camera.rotation.set(0, 0, 0); camera.fov = 50; camera.updateProjectionMatrix();
    for (page.material of looks) r.render(page, camera);
  };
  frame(draws); log = []; frame(draws);
  const seen = log; log = [];
  // What the game goes on to do after its last draw is not in the picture.
  camera.position.set(1, 2, 3); rig.rotation.set(0.7, 0.8, 0.9, "ZYX"); r.setClearColor("#ff0000", 0.5); box.material = black; ball.visible = false;
  const pose = () => JSON.stringify([camera.matrix, camera.matrixWorld, camera.projectionMatrix, camera.position, camera.rotation, camera.quaternion, rig.rotation, rig.quaternion, camera.layers.mask, r._clearColor, r.getMRT(), r.toneMapping, ball.visible, lamp.visible, name(ball.material), name(box.material), name(page.material)]);
  const before = pose();
  stage.newFrame(); stage.redraw();
  assert.deepEqual(log, seen);
  assert.equal(pose(), before, "everything is as the game left it");
  assert.deepEqual(stage.views().map((v: any) => [v.scene.name, !!v.area, v.camera.position.toArray().length, v.camera.layers.mask]), [["world", false, 3, 1], ["world", true, 3, 1], ["world", true, 3, 2]]);
  const at = new THREE.Vector3().setFromMatrixPosition(stage.views()[2].camera.matrixWorld);
  assert.ok(at.distanceTo(new THREE.Vector3(9, 9, 9).applyEuler(new THREE.Euler(0.1, 0.2, 0.3, "YXZ"))) < 1e-9, "a click looks from where the picture was taken");
});

test("a draw that fails leaves the others, the game's state and later frames alone", () => {
  const r = fresh(), scene = world(), camera = eye(), ball = thing(scene, "ball"), box = thing(scene, "box", 2);
  const draws = () => { camera.position.x = 1; r.render(scene, camera); camera.position.x = 2; r.render(scene, camera); };
  frame(draws); stage.newFrame();
  let calls = 0;
  stage.onRedraw = () => { if (!calls++) throw new Error("no such look"); };
  log = [];
  assert.throws(() => stage.redraw(), /no such look/);
  assert.deepEqual([log.length, camera.position.x], [1, 2]);
  stage.onRedraw = () => {};
  ball.onBeforeRender = () => { throw new Error("the game's own"); };
  assert.throws(() => stage.redraw(), /the game's own/);
  ball.onBeforeRender = () => {}; box.visible = false;
  log = []; frame(draws); stage.newFrame(); stage.redraw();
  assert.equal(log.length, 4, "the game's draws are noted again");
  box.visible = true;
});

test("a screen in the world that is drawn now and then belongs to the picture, and one drawn once is not drawn again", () => {
  const r = fresh(), scene = world(), film = world("film"), icon = world("icon"), camera = eye(), tv = new THREE.RenderTarget(8, 8), badge = new THREE.RenderTarget(8, 8);
  let n = 0;
  const draws = () => { if (n++ % 6 === 0) { r.setRenderTarget(tv); r.render(film, camera); } if (n === 8) { r.setRenderTarget(badge); r.render(icon, camera); } r.setRenderTarget(null); r.render(scene, camera); };
  for (let i = 0; i < 9; i++) frame(draws);
  stage.newFrame(); log = []; stage.redraw();
  assert.deepEqual(log.map((l: any) => l[0]), ["film", "world"]);
  assert.deepEqual(stage.views().map((v: any) => [v.scene.name, !!v.area]).sort(), [["film", false], ["icon", false], ["world", true]]);
  // A second later the screen is off.
  n = 1; for (let i = 0; i < 4; i++) { n = 1; frame(draws, 400); }
  stage.newFrame(); log = []; stage.redraw();
  assert.deepEqual([log.map((l: any) => l[0]), stage.views().length], [["world"], 1]);
});

test("post-processing is repeated as a whole, with what each pass saw", () => {
  const r = fresh(), scene = world(), hud = world("hud"), camera = eye(), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10), ball = thing(scene, "ball"), edited = paint("edited"), own = ball.material, half = Object.assign(new THREE.RenderTarget(8, 8), { name: "pass" });
  const pipeline = Object.assign(Object.create(THREE.RenderPipeline.prototype), { renderer: r, passes() {
    // The pass for the display runs first, and each looks at layers of its own for a while.
    const { mask } = camera.layers;
    r.setRenderTarget(half); r.render(hud, flat); camera.layers.set(3); r.render(scene, camera); r.render(scene, camera); camera.layers.mask = mask; r.setRenderTarget(null);
  } });
  // The tool's own looks go on for each pass, and are never taken for the game's.
  let on = false;
  const wear = () => { on = true; ball.material = edited; }, undress = () => { if (on) ball.material = own; on = false; };
  stage.onDraw = wear; stage.onRedraw = wear; stage.onDrawn = undress;
  const draws = () => { camera.position.x = 1; pipeline.render(); camera.position.x = 7; };
  frame(draws); log = []; frame(draws);
  const seen = log; log = [];
  stage.newFrame(); stage.redraw();
  stage.onDraw = stage.onRedraw = stage.onDrawn = () => {};
  assert.deepEqual(log, seen);
  assert.deepEqual([camera.position.x, camera.layers.mask, ball.material === own], [7, 1, true]);
  assert.deepEqual(stage.views().map((v: any) => v.scene.name), ["world", "world", "hud"], "the display is on top");
  const [{ cast }] = stage.views(), back = cast.put();
  assert.equal(ball.material, own);
  back();
});

// ------------------------------------------------------------------------------------------------ clicks

/** Draws scenes one after another over the whole window, or into a texture, and clicks. */
function click(draws: [scene: any, camera: any, target?: any][], x: number, y: number): string {
  const r = fresh();
  frame(() => { for (const [scene, camera, target = null] of draws) { r.setRenderTarget(target); r.render(scene, camera); } });
  const p = picker.pick(stage.views(), x * 800, y * 600);
  return typeof p === "string" ? p : p.mesh.name;
}

test("a click on a screen in the world lands where the shader has put the picture", () => {
  const film = world("film"), lens = eye(), target = new THREE.RenderTarget(8, 8), scene = world(), camera = eye(3);
  // In the picture: one thing at the top left, nothing elsewhere.
  thing(film, "cone", -1.5).position.y = 1.2;
  const page = new THREE.PlaneGeometry(2, 1.5), screen = (material: any) => { scene.clear(); const m = new THREE.Mesh(page, material); m.name = "screen"; scene.add(m); return m; };
  const at = (u: number, v: number) => { camera.updateMatrixWorld(); const p = new THREE.Vector3((u - 0.5) * 2, (v - 0.5) * 1.5, 0).project(camera); return click([[film, lens, target], [scene, camera]], (p.x + 1) / 2, (1 - p.y) / 2); };
  const node = (n: any, slot = "colorNode") => Object.assign(new THREE.MeshBasicNodeMaterial(), { [slot]: n });
  // Its first row is at v = 0, so on a plain surface the picture hangs upside down.
  screen(new THREE.MeshBasicMaterial({ map: target.texture }));
  assert.deepEqual([at(0.25, 0.25), at(0.25, 0.75), at(0.8, 0.25)], ["cone", "screen", "screen"]);
  // Models have it turned, in their own places or on the texture.
  const own = page.attributes.uv.array.slice();
  for (let i = 1; i < own.length; i += 2) page.attributes.uv.array[i] = 1 - own[i];
  assert.deepEqual([at(0.25, 0.75), at(0.25, 0.25)], ["cone", "screen"]);
  page.attributes.uv.array.set(own);
  target.texture.repeat.y = -1; target.texture.offset.y = 1;
  assert.deepEqual([at(0.25, 0.75), at(0.25, 0.25)], ["cone", "screen"]);
  target.texture.repeat.y = 1; target.texture.offset.y = 0;
  screen(node(texture(target.texture)));
  assert.equal(at(0.25, 0.25), "cone");
  screen(node(texture(target.texture, uv().flipY())));
  assert.equal(at(0.25, 0.75), "cone");
  // A portal shows what is behind it at the same place of the window.
  screen(node(texture(target.texture, screenUV)));
  assert.equal(click([[film, lens, target], [scene, camera]], 0.25, 0.25), "cone");
  // A mask or a reflection is no picture.
  screen(node(mix(color("#ffffff"), color("#000000"), texture(target.texture).r)));
  assert.equal(at(0.25, 0.25), "screen");
  screen(new THREE.MeshStandardMaterial({ envMap: target.texture, alphaMap: target.texture }));
  assert.equal(at(0.25, 0.25), "screen");
  // A page over the whole window is no thing in the world.
  camera.position.z = 1; screen(new THREE.MeshBasicMaterial({ map: target.texture })).scale.setScalar(4);
  assert.match(click([[film, lens, target], [scene, camera]], 0.5, 0.5), /nothing here/);
});

test("a click goes through what cannot be seen, and through nothing else", () => {
  const scene = world(), camera = eye(), wall = thing(scene, "wall", 0, -1, 1.5), hit = (more: [any, any][] = []) => click([[scene, camera], ...more], 0.5, 0.5);
  const front = (material: any) => { const m = thing(scene, "front", 0, 1, 1.01, material); return m; };
  const passes = (material: any) => { const m = front(material), out = hit(); scene.remove(m); return out; };
  assert.equal(passes(paint("box")), "front");
  assert.equal(passes(paint("shape for the physics", { colorWrite: false })), "wall");
  assert.equal(passes(paint("pane", { transparent: true, opacity: 0.3 })), "front");
  assert.equal(passes(paint("faded", { transparent: true, opacity: 0.01 })), "wall");
  // A hole in a leaf.
  const leaf = (alpha: number) => { const t = new THREE.DataTexture(new Uint8Array([0, 160, 0, alpha]), 1, 1); return paint("leaf", { map: t, alphaTest: 0.5 }); };
  assert.deepEqual([passes(leaf(255)), passes(leaf(20))], ["front", "wall"]);
  // The game's own aim must pass it, a click must not.
  const ghost = front(paint("box")); ghost.raycast = () => {};
  assert.equal(hit(), "front");
  scene.remove(ghost);
  // Outside of what the camera shows.
  camera.near = 4.8; camera.updateProjectionMatrix();
  assert.equal(passes(paint("box")), "wall");
  camera.near = 0.1; camera.far = 4; camera.updateProjectionMatrix();
  assert.match(hit(), /nothing here/);
  camera.far = 100; camera.updateProjectionMatrix();
  // The same scene drawn twice is no overlay, another one is.
  const pane = front(paint("pane", { transparent: true, opacity: 0.3 })), cover = world("cover");
  assert.equal(hit([[scene, camera]]), "front");
  scene.remove(pane); cover.add(pane);
  assert.equal(hit([[cover, camera]]), "wall");
  // Sprites have no shape to edit. A glow does not keep a click from what it lies on.
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial()); sprite.name = "label"; sprite.position.z = 1; scene.add(sprite);
  assert.match(hit(), /^label can't be edited: it is a flat picture/);
  sprite.material.blending = THREE.AdditiveBlending;
  assert.equal(hit(), "wall");
  assert.ok(wall);
});

test("a click sees the objects as they were in the picture", () => {
  const r = fresh(), scene = world(), camera = eye(), roof = thing(scene, "roof", 0, 1, 1.2), box = thing(scene, "box", 0, -1, 1.3);
  frame(() => { roof.visible = false; r.render(scene, camera); roof.visible = true; camera.position.x = 50; });
  const p = picker.pick(stage.views(), 400, 300);
  assert.deepEqual([p.mesh, roof.visible, camera.position.x], [box, true, 50]);
});

// ------------------------------------------------------------------------------------------------ numbers

const parse = (file: string, loader = new GLTFLoader()): Promise<any> => new Promise((done, fail) => loader.parse(bytesOf(file).slice().buffer, "", done, fail));
const rock = async (file = "rock") => (await parse(file, Object.assign(new GLTFLoader(), { liveEditURL: `http://game/assets/${file}.glb` }))).scene;
/** One frame with these scenes in it. */
const show = (...scenes: any[]) => { stage.newFrame(); for (const s of scenes) tracker.settle(s); };
const numbers = (objects: any[]) => objects.map(o => tracker.tag(o.getObjectByProperty("isMesh", true))?.copy.n);

test("a level that is built again has the numbers of the first time", async () => {
  tracker.assets.clear();
  const file = await rock(), scene = world(), told: string[] = [];
  let level = new THREE.Group();
  const start = (count: number, into = scene) => { level.removeFromParent(); level = new THREE.Group(); const all = Array.from({ length: count }, () => file.clone()); level.add(...all); into.add(level); return all; };
  assert.deepEqual([start(3)].map(l => (show(scene), numbers(l))), [[2, 3, 4]]);
  // Others are there still: counting goes on.
  const enemy = file.clone(); scene.add(enemy); show(scene);
  assert.deepEqual(numbers([enemy]), [5]);
  enemy.removeFromParent();
  tracker.onCopy = (c: any) => told.push(c.id);
  const again = start(5);
  told.length = 0; show(scene);
  assert.deepEqual([numbers(again), told], [[2, 3, 4, 5, 6], ["rock#2", "rock#3", "rock#4", "rock#5", "rock#6"]], "the copies are told apart anew");
  const late = file.clone(); scene.add(late); show(scene);
  assert.deepEqual(numbers([late]), [7]);
  late.removeFromParent();
  // Fewer than before, and a whole new scene. The old one might only be a frame late.
  const next = world(), over = level, few = start(2, next);
  scene.add(over);
  show(next);
  assert.deepEqual(numbers(few), [8, 9]);
  show(next);
  assert.deepEqual(numbers(few), [2, 3]);
  // One that had left comes back while others are there.
  next.add(late); show(next);
  assert.deepEqual(numbers([late, ...few]), [4, 2, 3]);
  tracker.onCopy = () => {};
});

test("scenes that are drawn together count together, whichever is first and however seldom", async () => {
  tracker.assets.clear();
  const file = await rock(), scene = world(), shelf = world("shelf"), [a, b, c] = [file.clone(), file.clone(), file.clone()];
  scene.add(a); show(scene); show(scene);
  shelf.add(b); show(shelf, scene); show(shelf, scene);
  assert.deepEqual(numbers([a, b]), [2, 3]);
  // The menu goes away and comes back, and the game's own copies do too.
  for (let i = 0; i < 3; i++) show(shelf);
  shelf.add(c); show(shelf); show(shelf);
  assert.deepEqual(numbers([a, b, c]), [2, 3, 4]);
  show(scene);
  assert.deepEqual(numbers([a]), [2]);
});

test("meshes built in code start over with their level too", () => {
  tracker.assets.clear(); tracker.wanted.clear();
  const scene = world(), brick = () => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1.375, 1)); m.name = "Brick"; scene.add(m); return m; };
  const first = [brick(), brick(), brick()];
  show(scene);
  assert.equal(tracker.adoptMade(first[1], () => bytesOf("rock")).copy.id, "Brick#2");
  scene.remove(...first);
  const second = [brick(), brick(), brick(), brick()];
  show(scene);
  assert.deepEqual(numbers(second), [1, 2, 3, 4]);
  scene.remove(second[0]); const more = brick(); show(scene);
  assert.deepEqual(numbers([more]), [5]);
});

test("files from memory have no place in the project, and a game's own loader counts each copy once", async () => {
  tracker.assets.clear();
  const load = async (liveEditURL: string, liveEditName: string, Loader = GLTFLoader) => { const { scene } = await parse("rock", Object.assign(new Loader(), { liveEditURL, liveEditName })); return tracker.tag(scene.getObjectByProperty("isMesh", true)).copy; };
  for (const url of ["blob:http://game/6f", "http://game/__threert_blob/1", "data:model/gltf-binary;base64,Z2xURg"]) {
    const { asset } = await load(url, "assets/rock.glb");
    assert.match(asset.key, /^code:rock-[0-9a-f]{16}$/);
    assert.equal(asset.inside, true);
  }
  assert.match((await load("blob:http://game/6f", "blob:http://game/6f")).asset.key, /^code:Model-/);
  class Models extends GLTFLoader {}
  tracker.assets.clear();
  const url = "http://game/assets/rock.glb", ids = [(await load(url, url, Models as any)).id, (await load(url, url)).id, (await load(url, url, Models as any)).id];
  assert.deepEqual(ids, ["rock#1", "rock#2", "rock#3"]);
});
