// What the live editor takes from the pictures a game draws: how a paused picture is repeated, which object is under a
// click, also on a screen in the world, and which number a copy gets. On real three.js objects, without a renderer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesOf } from "./samples.ts";

// The game's side is written for a browser, and its types are checked there (editor/tsconfig.json).
Object.assign(globalThis, { self: globalThis, location: { href: "http://game/index.html" }, requestAnimationFrame: () => 0 });
const load = (name: string): Promise<any> => import(name);
const [{ Tracker }, { Swapper }, { Stage }, { Clock }, { Picker }, { Look }] = await Promise.all(["track", "swap", "stage", "clock", "pick", "look"].map(n => load(`../game/${n}.ts`)));
const THREE = await load("three/webgpu"), { texture, screenUV, uv, mix, color, uniform, vec4, Fn, storage } = await load("three/tsl"), { GLTFLoader } = await load("three/addons/loaders/GLTFLoader.js");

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

test("things that the game moves or lights anew between two draws stand in each as they did", () => {
  const r = fresh(), scene = world(), camera = eye(), sky = thing(scene, "sky"), lamp = new THREE.PointLight("#ffffff", 1), seen: unknown[] = [];
  scene.add(lamp); scene.background = new THREE.Color("#102030"); scene.fog = new THREE.Fog("#ffffff", 1, 9);
  sky.onBeforeRender = () => { sky.updateWorldMatrix(true, false); seen.push([sky.matrixWorld.elements.join(), lamp.intensity, lamp.color.getHex(), scene.background.getHex(), scene.fog.far]); };
  const draws = () => { for (const x of [-3, 3]) { camera.position.x = sky.position.x = x; sky.rotation.y = x; sky.scale.setScalar(9 + x); lamp.intensity = x + 4; lamp.color.set(x + 9); scene.background.set(x + 20); scene.fog.far = x + 30; r.render(scene, camera); } };
  frame(draws); seen.length = 0; frame(draws);
  const first = seen.splice(0);
  // The body goes back to where the physics have it.
  sky.position.set(7, 7, 7); sky.rotation.y = 1; lamp.intensity = 100;
  const left = JSON.stringify([sky.position, sky.quaternion, sky.rotation, sky.scale, lamp, scene.background, scene.fog]);
  stage.newFrame(); stage.redraw();
  assert.deepEqual(seen.splice(0), first);
  assert.equal(JSON.stringify([sky.position, sky.quaternion, sky.rotation, sky.scale, lamp, scene.background, scene.fog]), left);
  // A click finds it where it was drawn, and not where it is.
  sky.onBeforeRender = () => {}; sky.scale.setScalar(1); sky.rotation.y = 0;
  frame(() => { camera.position.x = 0; sky.position.set(0, 0, 0); r.render(scene, camera); sky.position.set(50, 0, 0); }); stage.newFrame();
  const found = picker.pick(stage.views(), 400, 300);
  assert.deepEqual([found.mesh?.name, found.clicked?.size, sky.position.x], ["sky", [1, 1, 1], 50]);
});

test("an object that an edit moves in the pause stands there in every draw, and is clicked there", () => {
  const r = fresh(), scene = world(), camera = eye(), ball = thing(scene, "ball"), box = thing(scene, "box", 2), shown: number[][] = [];
  // In one of the draws the game has it higher up and turned.
  const draws = () => { ball.position.y = 1; ball.rotation.x = 0.5; r.render(scene, camera); ball.position.y = 0; ball.rotation.x = 0; r.render(scene, camera); };
  frame(draws); stage.newFrame();
  const redraw = () => { shown.length = 0; ball.onBeforeRender = () => { shown.push([...new THREE.Vector3().setFromMatrixPosition(ball.matrixWorld).toArray(), ball.quaternion.x].map((v: number) => +v.toFixed(3) || 0)); }; stage.redraw(); return structuredClone(shown); };
  const was = redraw(), at = () => tracker.silently(() => picker.under(stage.views(), 400 - 150, 300))?.mesh.name, turned = +Math.sin(0.25).toFixed(3);
  assert.deepEqual(was, [[0, 1, 0, turned], [0, 0, 0, 0]]);
  stage.moves(ball, () => { ball.position.x -= 1.2; });
  assert.deepEqual(redraw(), [[-1.2, 1, 0, turned], [-1.2, 0, 0, 0]]);
  assert.deepEqual([ball.position.x, box.position.x], [-1.2, 2]);
  assert.equal(at(), "ball");
  stage.moves(ball, () => { ball.position.x = 0; });
  assert.deepEqual(redraw(), was);
});

test("one material for several steps has the numbers and textures of each", () => {
  const r = fresh(), scene = world(), camera = eye(), [a, b] = ["a", "b"].map(name => Object.assign(new THREE.RenderTarget(8, 8), { name })), from = texture(a.texture), by = uniform(new THREE.Vector2()), hidden = uniform(0);
  const quad = new THREE.QuadMesh(new THREE.MeshBasicNodeMaterial()), seen: unknown[] = [];
  thing(scene, "ball"); quad.name = "blur"; quad.material.colorNode = Fn(() => vec4(hidden))().add(from.sample(uv().add(by)));
  // The shader's writer meets what is inside a function.
  const write = () => { try { hidden.generate({ material: quad.material }); } catch { /* It has no real shader to write. */ } };
  quad.onBeforeRender = () => { write(); seen.push([from.value.uuid, by.value.x, hidden.value]); };
  const draws = () => {
    r.setRenderTarget(a); r.render(scene, camera);
    from.value = a.texture; by.value.set(1, 0); hidden.value = 1; r.setRenderTarget(b); quad.render(r);
    from.value = b.texture; by.value.set(2, 0); hidden.value = 2; r.setRenderTarget(null); quad.render(r);
  };
  frame(draws); seen.length = 0; frame(draws);
  const first = seen.splice(0);
  by.value.set(9, 9); hidden.value = 9;
  stage.newFrame(); stage.redraw();
  assert.deepEqual([seen, from.value === b.texture, by.value.x, hidden.value], [first, true, 9, 9]);
  // The world is only in textures. A click finds it, also when the game draws a display over it.
  assert.equal(picker.pick(stage.views(), 400, 300).mesh.name, "ball");
  const hud = world("hud"), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10);
  thing(hud, "badge", 0.8, -1, 0.2);
  frame(() => { draws(); r.autoClear = false; r.render(hud, flat); r.autoClear = true; }); stage.newFrame();
  assert.deepEqual([[400, 300], [720, 300]].map(([x, y]) => picker.pick(stage.views(), x, y).mesh?.name), ["ball", "badge"]);
});

test("a texture that goes on from what it had is left alone, until an edit has to come through", () => {
  const r = fresh(), scene = world(), camera = eye(), tracks = new THREE.RenderTarget(8, 8), marks = world("marks"), [a, b] = [0, 1].map(() => new THREE.RenderTarget(8, 8));
  const step = (from: any, name: string) => Object.assign(new THREE.QuadMesh(Object.assign(new THREE.MeshBasicNodeMaterial(), { colorNode: texture(from.texture) })), { name }), there = step(a, "there"), back = step(b, "back"), trail = new THREE.RenderTarget(8, 8);
  const veil = Object.assign(new THREE.QuadMesh(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.1 })), { name: "veil" }), show = step(trail, "show"), hero = world("hero");
  thing(marks, "wheel"); thing(hero, "sword"); thing(scene, "ground");
  frame(() => { for (let i = 0; i < 2; i++) r.clear(); });
  const draws = () => {
    r.autoClear = false; r.setRenderTarget(tracks); r.render(marks, camera); r.setRenderTarget(trail); veil.render(r); r.render(hero, camera); r.autoClear = true;
    // Water: two steps, from one texture into the other and back.
    r.setRenderTarget(b); there.render(r); r.setRenderTarget(a); back.render(r); r.setRenderTarget(null); r.render(scene, camera); r.autoClear = false; show.render(r); r.autoClear = true;
  };
  for (let i = 0; i < 3; i++) frame(draws);
  stage.newFrame();
  const drawn = () => { log = []; stage.redraw(); return log.map((l: any) => l[0]); };
  assert.deepEqual(drawn(), ["there", "world", "show"], "the first step is the same however often it is made");
  stage.touch(hero);
  assert.deepEqual(drawn(), ["veil", "hero", "there", "world", "show"]);
  for (let i = 0; i < 80; i++) drawn();
  assert.deepEqual(drawn(), ["there", "world", "show"]);
  stage.touch(marks);
  assert.deepEqual(drawn(), ["marks", "there", "world", "show"]);
});

test("a trail that two pipelines keep in turns is left alone, and the world in it is not", () => {
  const r = fresh(), scene = world(), camera = eye(), [now, a, b] = ["now", "a", "b"].map(name => Object.assign(new THREE.RenderTarget(8, 8), { name }));
  thing(scene, "sword");
  const pipeline = (node: any, name: string) => Object.assign(Object.create(THREE.RenderPipeline.prototype), { renderer: r, _quadMesh: { material: Object.assign(new THREE.MeshBasicNodeMaterial(), { fragmentNode: node }) }, passes() { r.clear(); log.push([name]); } });
  const mixed = (from: any) => texture(now.texture).max(texture(from.texture).mul(0.9)), turns = [pipeline(mixed(b), "into a"), pipeline(mixed(a), "into b")], shown = [a, b].map(t => pipeline(texture(t.texture), `show ${t.name}`));
  let n = 0;
  const draws = () => { const i = n++ % 2; r.setRenderTarget(now); r.render(scene, camera); r.setRenderTarget([a, b][i]); turns[i].render(); r.setRenderTarget(null); shown[i].render(); };
  for (let i = 0; i < 6; i++) frame(draws);
  stage.newFrame();
  const drawn = () => { log = []; stage.redraw(); return log.map((l: any) => l[0]).filter((l: string) => l !== "clear"); };
  // The one on screen is "b". The game draws "a" anew before it looks at it.
  for (let i = 0; i < 3; i++) assert.deepEqual(drawn(), ["into a", "world", "show b"]);
  stage.touch(scene);
  assert.deepEqual(drawn(), ["into a", "world", "into b", "show b"]);
});

test("a pause leaves the game's buffers and bounds with the game", () => {
  const r = fresh(), data = new Float32Array(16), lights = new THREE.StorageBufferAttribute(data, 4), page = new THREE.QuadMesh(new THREE.MeshBasicNodeMaterial());
  page.material.colorNode = storage(lights, "vec4", 4).element(0);
  const draws = () => { data[0]++; page.render(r); };
  frame(draws); frame(draws); data[0] = 7;
  stage.newFrame(); stage.redraw();
  assert.deepEqual([lights.array === data, data[0]], [true, 7]);
  const scene = world(), camera = eye(), herd = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), paint("herd"), 2);
  herd.name = "herd"; herd.setMatrixAt(0, new THREE.Matrix4()); herd.setMatrixAt(1, new THREE.Matrix4().makeTranslation(3, 0, 0)); scene.add(herd);
  assert.deepEqual([click([[scene, camera]], 0.5, 0.5), herd.boundingBox, herd.boundingSphere], ["herd", null, null]);
  herd.computeBoundingBox(); herd.computeBoundingSphere();
  const { boundingBox, boundingSphere } = herd;
  assert.equal(click([[scene, camera]], 0.5, 0.5), "herd");
  assert.ok(herd.boundingBox === boundingBox && herd.boundingSphere === boundingSphere && boundingBox.containsPoint(new THREE.Vector3(3, 0, 0)));
});

test("a frame can have very many draws", () => {
  const r = fresh(), slots = Array.from({ length: 150 }, (_, i) => world(`slot${i}`)), camera = eye();
  for (const s of slots) thing(s, s.name);
  frame(() => slots.forEach((s, i) => { r.setViewport(i, 0, 1, 1); r.render(s, camera); })); r.setViewport(0, 0, 800, 600);
  stage.newFrame(); log = []; stage.redraw();
  assert.equal(log.length, 150);
  for (let i = 0; i < 2; i++) frame(() => { r.render(slots[0], camera); });
  assert.ok(stage.spare.length <= 1, "what it took is let go of");
});

// ------------------------------------------------------------------------------------------------ looking around

test("the player's own camera shows the paused world from elsewhere, and the game finds its camera where it was", () => {
  const r = fresh(), scene = world(), map = world("map"), camera = eye(), rig = new THREE.Group().add(camera), above = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10), glow = Object.assign(new THREE.RenderTarget(8, 8), { name: "glow" });
  scene.add(rig); rig.position.set(1, 0, 0); rig.rotation.y = 0.3; thing(scene, "ball");
  const tool = thing(camera, "tool", 0.3, -1, 0.1), sky = thing(scene, "sky", 0, 0, 60, paint("blue", { side: THREE.BackSide })), seen: Record<string, number[]> = {};
  for (const o of [tool, sky]) o.onBeforeRender = () => { seen[o.name] = o.matrixWorld.elements.slice(12, 15); };
  const draws = () => {
    camera.getWorldPosition(sky.position); r.setRenderTarget(glow); r.render(scene, camera); r.setRenderTarget(null); r.render(scene, camera);
    // The same camera looks back for a mirror.
    camera.rotation.y = Math.PI; r.render(scene, camera); camera.rotation.y = 0;
    r.autoClear = false; r.render(map, above); r.autoClear = true;
  };
  frame(draws); log = []; frame(draws); stage.newFrame();
  const first = log.map((l: any) => l[3]), was = seen.tool, left = () => JSON.stringify([camera, tool, sky, rig].map(o => [o.position, o.quaternion, o.rotation, o.matrix, o.matrixAutoUpdate]).concat([[camera.projectionMatrix, camera.projectionMatrixInverse]])), before = left();
  assert.equal(stage.view.scene.name, "world");
  const free = stage.look();
  assert.ok(free.at.distanceTo(new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)) < 1e-12);
  log = []; stage.redraw();
  const near = (a: string, b: string) => { const [x, y] = [a, b].map(s => s.split(",").map(Number)); return x.every((v, i) => Math.abs(v - y[i]) < 1e-12); };
  assert.ok(log.every((l: any, i) => near(l[3], first[i])), "it starts where the game's camera is");
  free.turn(new THREE.Vector3(), 2, 0.5);
  const there = free.world.elements.join();
  log = []; stage.redraw();
  assert.deepEqual(log.map((l: any, i) => near(l[3], there) ? "free" : near(l[3], first[i]) ? "own" : "?"), ["free", "free", "own", "own"]);
  assert.ok(new THREE.Vector3(...seen.tool).distanceTo(new THREE.Vector3(...was)) < 1e-9, "what the camera carries stays in the world");
  log = []; r.setRenderTarget(null);
  assert.equal(left(), before);
  // The mirror's picture is the last to draw it, from the game's place.
  let skies: number[][] = [];
  sky.onBeforeRender = () => { skies.push(sky.matrixWorld.elements.slice(12, 15)); };
  stage.redraw();
  assert.ok(new THREE.Vector3(...skies[0]).distanceTo(free.at) < 1e-9, "the sky goes along");
  assert.ok(new THREE.Vector3(...skies[2]).distanceTo(sky.position) < 1e-9);
  stage.free = undefined; stage.newFrame(); log = []; stage.redraw();
  assert.deepEqual(log.map((l: any) => l[3]), first);
  assert.equal(left(), before);
});

test("one can click what the game's camera does not see", () => {
  const r = fresh(), scene = world(), camera = eye(), at = (x: number, y: number) => { const p = picker.pick(stage.views(), x, y); return p.mesh?.name ?? p; };
  thing(scene, "wall", 0, 0, 2); thing(scene, "chest", 0, -4, 1); thing(scene, "behind", 0, 9, 1);
  frame(() => r.render(scene, camera)); stage.newFrame();
  assert.equal(at(400, 300), "wall");
  const free = stage.look(), middle = new THREE.Vector3(0, 0, -4);
  free.turn(middle, Math.PI, 0);
  assert.equal(at(400, 300), "chest");
  const { place } = picker.pick(stage.views(), 400, 300);
  assert.deepEqual([place.away.map(Math.round), place.right.map(Math.round)], [[0, 0, 1], [-1, 0, 0]], "left, right and behind are the player's");
  // Head over heels is as far as it goes.
  free.turn(middle, 0, 9);
  assert.ok(Math.abs(free.at.distanceTo(middle) - 9) < 1e-9 && free.at.y > 4.99 && new THREE.Vector3(0, 1, 0).applyQuaternion(free.turned).y > 0, `${free.at.toArray()}`);
  assert.equal(at(400, 300), "chest");
  // The place one comes closer to stays under the pointer.
  const spot = picker.under(stage.views(), 430, 280), on = () => { const { camera } = stage.view; return spot.point.clone().project(camera).toArray().slice(0, 2).map((v: number) => Math.round(v * 1e6)); }, was = on();
  free.near(spot.point, 0.5);
  assert.deepEqual(on(), was);
  stage.free = undefined;
  assert.equal(at(400, 300), "wall");
});

test("a camera without perspective comes closer too", () => {
  const r = fresh(), scene = world(), camera = new THREE.OrthographicCamera(-4, 4, 3, -3, 0.1, 50);
  camera.position.set(5, 5, 5); camera.lookAt(0, 0, 0);
  thing(scene, "house", 1);
  frame(() => r.render(scene, camera)); stage.newFrame();
  const lens = camera.projectionMatrix.toArray(), free = stage.look(), spot = new THREE.Vector3(1, 0, 0), on = () => spot.clone().project(stage.view.camera), was = on();
  free.near(spot, 0.5);
  assert.ok(on().distanceTo(was) < 1e-9);
  assert.equal(stage.view.camera.projectionMatrix.elements[0], lens[0] * 2);
  log = []; stage.redraw();
  assert.equal((log[0] as any)[5].split(",")[0], String(lens[0] * 2));
  assert.deepEqual(camera.projectionMatrix.toArray(), lens);
  stage.free = undefined;
});

test("a room that is a box seen from inside has a floor and walls to point at, and a painted sky has none", () => {
  const r = fresh(), scene = world(), camera = eye(3), lit = new THREE.MeshStandardMaterial({ side: THREE.BackSide }), room = thing(scene, "room", 0, 0, 10, lit), under = (x: number, y: number) => picker.under(stage.views(), x, y);
  const facing = (u: any) => u.facing.toArray().map((v: number) => v || 0), look = () => { frame(() => r.render(scene, camera)); stage.newFrame(); };
  look();
  const wall = under(400, 300);
  camera.lookAt(0, -5, 0); look();
  const floor = under(400, 300);
  assert.deepEqual([wall.mesh.name, wall.sky, facing(wall), +wall.point.z.toFixed(3)], ["room", false, [0, 0, 1], -5]);
  assert.deepEqual([floor.sky, facing(floor), +floor.point.y.toFixed(3)], [false, [0, 1, 0], -5]);
  room.material = paint("sky", { side: THREE.BackSide }); look();
  assert.equal(under(400, 300).sky, true);
});

test("a drag looks around, a press that stays where it is is a click", () => {
  const r = fresh(), scene = world(), camera = eye(), did: string[] = [];
  thing(scene, "ball"); thing(scene, "sky", 0, 0, 80, paint("sky", { side: THREE.BackSide }));
  frame(() => r.render(scene, camera)); stage.newFrame();
  const look = new Look(stage, { under: (x: number, y: number) => picker.under(stage.views(), x, y), click: (x: number, y: number) => did.push(`click ${x} ${y}`), begun: () => did.push("begun"), moved: () => did.push("moved") });
  const send = (type: string, x = 0, y = 0, more = {}) => look.handle({ type, clientX: x, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1, preventDefault() { did.push(`no ${type}`); }, ...more }, false), done = () => did.splice(0);
  send("pointerdown", 400, 300); send("pointermove", 402, 301); send("pointerup", 402, 301);
  assert.deepEqual([done(), stage.free], [["click 400 300"], undefined]);
  send("pointerdown", 400, 300); send("pointermove", 550, 300); send("pointermove", 700, 300); send("pointerup", 700, 300);
  assert.deepEqual(done(), ["begun", "moved", "moved"]);
  // Half the picture's height is half a turn. The ball's front, on which it was held, stays in the middle.
  const { free } = stage, front = new THREE.Vector3(0, 0, 0.5);
  assert.ok(free.at.distanceTo(new THREE.Vector3(0, 0, -4)) < 1e-9, `${free.at.toArray()}`);
  // To the side: the place under the pointer goes along with it.
  send("pointerdown", 400, 300, { shiftKey: true }); send("pointermove", 460, 330); send("pointerup", 460, 330);
  const at = new THREE.Vector3(0, 0, -0.5).project(stage.view.camera);
  assert.ok(Math.abs((at.x + 1) * 400 - 460) < 1 && Math.abs((1 - at.y) * 300 - 330) < 1, `${(at.x + 1) * 400} ${(1 - at.y) * 300}`);
  // On the sky, it turns where it stands.
  done(); const stands = free.at.clone(), turned = free.turned.clone();
  send("pointerdown", 40, 40); send("pointermove", 90, 40); send("pointermove", 95, 40, { buttons: 0 }); send("pointermove", 200, 40);
  assert.ok(free.at.equals(stands) && !free.turned.equals(turned));
  assert.deepEqual(done(), ["begun", "moved"], "let go of outside of the window");
  send("wheel", 460, 330, { deltaY: -100, deltaMode: 0 });
  assert.ok(free.at.distanceTo(front) < stands.distanceTo(front));
  assert.deepEqual(done(), ["moved", "no wheel"]);
  // A key that was down before the pause does not fly.
  const { x } = free.at; send("keydown", 0, 0, { code: "KeyD", repeat: true }); look.frame();
  assert.equal(free.at.x, x);
  send("keydown", 0, 0, { code: "KeyD" }); look.flown -= 50; look.frame();
  assert.notEqual(free.at.x, x);
  look.end(); stage.free = undefined;
});

// ------------------------------------------------------------------------------------------------ clicks

test("what a map in the corner lies over can't be clicked through it", () => {
  const r = fresh(), scene = world(), map = world("map"), camera = eye(), above = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10), at = (x: number, y: number) => { const p = picker.pick(stage.views(), x, y); return p.mesh?.name ?? p; };
  thing(scene, "tower", 2, 0, 1.5);
  above.position.z = 5; thing(map, "marker", 0.8, 0, 0.2);
  const draws = (clears: boolean) => frame(() => {
    r.render(scene, camera); r.setScissorTest(true); r.setScissor(500, 200, 200, 200); r.setViewport(500, 200, 200, 200); r.autoClear = false; if (clears) r.clear();
    r.render(map, above); r.autoClear = true; r.setScissorTest(false); r.setViewport(0, 0, 800, 600);
  });
  draws(true); stage.newFrame();
  assert.deepEqual([at(600, 300), at(680, 300), at(720, 300)], ["There is nothing here. Click an object.", "marker", "tower"]);
  draws(false); stage.newFrame();
  assert.equal(at(600, 300), "tower", "a map without a ground of its own");
  frame(() => { r.render(scene, camera); r.autoClear = false; r.clear(false, true, false); r.render(map, above); r.autoClear = true; }); stage.newFrame();
  assert.equal(at(600, 300), "tower", "only the depth is cleared for what is drawn on top");
});

test("a marker that is drawn over everything is what one clicks, and a wall that is cut away is not", () => {
  const scene = world(), camera = eye(), cut = new THREE.ClippingGroup();
  scene.add(cut); cut.clippingPlanes = [new THREE.Plane(new THREE.Vector3(1, 0, 0), 0)];
  thing(cut, "wall", 0, 2, 2); thing(scene, "hero", -0.3, 0, 0.8); const marker = thing(scene, "marker", 0.4, 0, 0.4, paint("over", { depthTest: false }));
  assert.deepEqual([[0.45, 0.5], [0.55, 0.5], [0.62, 0.7]].map(([x, y]) => click([[scene, camera]], x, y)), ["hero", "marker", "wall"]);
  marker.renderOrder = -1;
  assert.equal(click([[scene, camera]], 0.55, 0.5), "wall", "one that is drawn first is covered");
  cut.enabled = false;
  assert.equal(click([[scene, camera]], 0.45, 0.5), "wall");
});

/** Draws scenes one after another over the whole window, or into a texture, and clicks. */
function click(draws: [scene: any, camera: any, target?: any][], x: number, y: number): string {
  const r = fresh();
  frame(() => { for (const [scene, camera, target = null] of draws) { r.setRenderTarget(target); r.render(scene, camera); r.autoClear = !!target; } });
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

test("a click goes through the steps of a post-processing that the game has written itself, wherever its shaders put them", () => {
  const film = world("film"), lens = eye(), [first, second] = [0, 1].map(() => new THREE.RenderTarget(8, 8)), bare = new THREE.Camera();
  const cone = thing(film, "cone", -1.5); cone.position.y = 1.2; lens.updateMatrixWorld();
  const p = cone.position.clone().project(lens), there = [(p.x + 1) / 2, (1 - p.y) / 2] as const;
  // One triangle that reaches over the whole picture, without places on a texture, and a quad that only the shader makes as large.
  const triangle = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3)), quad = new THREE.PlaneGeometry(1, 1);
  const step = (name: string, shape: any, from: any) => { const scene = world(name), m = new THREE.Mesh(shape, new THREE.ShaderMaterial({ vertexShader: "void main() { gl_Position = vec4(position.xy * 2.0, 0.0, 1.0); }", uniforms: { time: { value: 1 }, tColor: { value: from.texture } }, depthTest: false, depthWrite: false })); m.name = name; m.frustumCulled = false; scene.add(m); return scene; };
  for (const [a, b] of [[triangle, quad], [quad, triangle]]) {
    const draws: [any, any, any?][] = [[film, lens, first], [step("fog", a, first), bare, second], [step("haze", b, second), bare]];
    assert.equal(click(draws, ...there), "cone");
    assert.match(click(draws, 0.8, 0.8), /nothing here/, "and is no thing itself");
  }
});

test("what is drawn with a bare camera and stands somewhere is a thing, and not a page over the picture", () => {
  const scene = world(), camera = eye(), hud = world("hud"), bare = new THREE.Camera(), draws: [any, any][] = [[scene, camera], [hud, bare]];
  thing(scene, "hero"); const icon = thing(hud, "icon", 0.7, 0, 0.2); icon.position.y = 0.7;
  assert.deepEqual([click(draws, 0.5, 0.5), click(draws, 0.85, 0.15)], ["hero", "icon"]);
  // Without a projection the smaller z lies in front.
  const [near, far] = [-0.5, 0.5].map((z, i) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.3), paint("own")); m.name = ["near", "far"][i]; m.position.set(-0.7, 0.7, z); hud.add(m); return m; });
  assert.equal(click(draws, 0.15, 0.15), "near");
  near.position.z = 0.8; assert.equal(click(draws, 0.15, 0.15), "far"); far.visible = false;
  // A projection that the game has worked out by itself, without its inverse.
  const lens = eye(), own = new THREE.Camera(); own.position.z = 5; own.projectionMatrix.copy(lens.projectionMatrix);
  assert.equal(click([[scene, own]], 0.5, 0.5), "hero");
});

test("a small piece that a shader puts on the screen is no page, and a page can do without corners of its own", () => {
  const scene = world(), camera = eye(), hud = world("hud"), bare = new THREE.Camera(), film = new THREE.RenderTarget(8, 8), shader = (more = {}) => new THREE.ShaderMaterial({ vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }", ...more });
  thing(scene, "hero"); thing(scene, "tree", 1.5);
  const bar = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.05).translate(-0.7, 0.9, 0), shader()), cross = new THREE.Mesh(new THREE.PlaneGeometry(0.03, 0.04), shader()); bar.name = "bar"; cross.name = "cross";
  const at = (x: number, y: number) => click([[scene, camera], [hud, bare]], x, y);
  hud.add(bar); assert.deepEqual([at(0.5, 0.5), at(0.74, 0.5), at(0.15, 0.05)], ["hero", "tree", "bar"]);
  hud.add(cross); assert.deepEqual([at(0.5, 0.5), at(0.74, 0.5)], ["cross", "tree"]);
  // Three corners made from their numbers.
  const page = world("page"), triangle = new THREE.BufferGeometry(); triangle.setDrawRange(0, 3);
  page.add(new THREE.Mesh(triangle, shader({ vertexShader: "void main() { gl_Position = vec4(float(gl_VertexID / 2) * 4.0 - 1.0, float(gl_VertexID % 2) * 4.0 - 1.0, 0.0, 1.0); }", uniforms: { t: { value: film.texture } } })));
  assert.deepEqual([[0.5, 0.5], [0.74, 0.5]].map(([x, y]) => click([[scene, camera, film], [page, bare]], x, y)), ["hero", "tree"]);
});

test("a bare camera shows nothing beyond its far end, and each picture has it as it stood then", () => {
  const scene = world(), lens = eye(), own = new THREE.Camera(); lens.far = 8; lens.updateProjectionMatrix();
  own.position.z = 5; own.projectionMatrix.copy(lens.projectionMatrix);
  thing(scene, "hill", 0, -10); assert.match(click([[scene, own]], 0.5, 0.5), /nothing here/);
  thing(scene, "one", -3); thing(scene, "two", 3);
  const r = fresh(); frame(() => { for (const [i, x] of [-3, 3].entries()) { own.position.x = x; r.setViewport(i * 400, 0, 400, 600); r.render(scene, own); r.autoClear = false; } r.autoClear = true; });
  assert.deepEqual([200, 600].map(x => picker.pick(stage.views(), x, 300).mesh?.name), ["one", "two"]);
});

test("of two surfaces in one plane, the one that is drawn later is seen", () => {
  const scene = world(), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10), piece = (name: string, size: number, more = {}) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), paint("own", more)); m.name = name; m.position.z = -1; scene.add(m); return m; };
  piece("panel", 1); const button = piece("button", 0.2), at = (x: number) => click([[scene, flat]], x, 0.5);
  assert.deepEqual([at(0.5), at(0.65)], ["button", "panel"]);
  button.renderOrder = -1; assert.equal(at(0.5), "panel"); button.renderOrder = 0;
  piece("label", 0.1, { transparent: true }).renderOrder = -1; assert.equal(at(0.5), "label", "what can be seen through comes after the rest");
});

test("a click finds an animated figure where it stands, and leaves no trace on what it tests", () => {
  const scene = world(), camera = eye(), g = new THREE.BoxGeometry(1, 1, 1), n = g.attributes.position.count, bone = new THREE.Bone(), { raycast } = THREE.Mesh.prototype;
  g.setAttribute("skinIndex", new THREE.BufferAttribute(new Uint16Array(n * 4), 4)); g.setAttribute("skinWeight", new THREE.BufferAttribute(Float32Array.from({ length: n * 4 }, (_, i) => +!(i % 4)), 4));
  const figure = new THREE.SkinnedMesh(g, paint("own")); figure.name = "figure"; figure.add(bone); figure.bind(new THREE.Skeleton([bone])); scene.add(figure); bone.position.x = 1.5;
  const path = thing(scene, "path", -1.5);
  assert.deepEqual([click([[scene, camera]], 0.74, 0.5), g.boundingSphere, path.geometry.boundingSphere, path.geometry.boundingBox], ["figure can't be edited: the game builds this moving shape in code, which can't be edited yet.", null, null, null]);
  assert.match(click([[scene, camera]], 0.5, 0.5), /nothing here/);
  // A library that speeds rays up tests the shape as it is at rest.
  THREE.Mesh.prototype.raycast = function (this: any, ...args: unknown[]) { if (!this.isSkinnedMesh) raycast.apply(this, args); };
  try { assert.match(click([[scene, camera]], 0.74, 0.5), /^figure/); } finally { THREE.Mesh.prototype.raycast = raycast; }
  class Crowd extends THREE.SkinnedMesh { raycast(...[, hits]: any[]) { hits.push({ object: this, distance: 1, point: new THREE.Vector3(), face: { a: 0, b: 1, c: 2, normal: new THREE.Vector3(0, 0, 1) } }); } }
  const crowd = Object.assign(new (Crowd as any)(g, paint("own")), { name: "crowd" }); scene.add(crowd);
  assert.match(click([[scene, camera]], 0.3, 0.9), /^crowd/, "one that knows better itself is asked");
});

test("a view says whether its colours are shown as the numbers they are", () => {
  const scene = world(), camera = eye(), page = world("page"), over = world("over"), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), targets = [0, 1, 2].map(() => new THREE.RenderTarget(8, 8));
  thing(scene, "hero");
  type Step = [text: string, more?: { uniforms?: object; defines?: object }];
  type Look = { isWebGLRenderer?: boolean; outputColorSpace?: string; outputEncoding?: number };
  /** `steps`: the shaders that the picture goes through one after another, each with its uniforms and defines. `more`: what else is drawn. */
  const shown = (look: Look, steps: Step[] = [], more?: (r: any) => void) => {
    const r = Object.defineProperties(fresh(), Object.getOwnPropertyDescriptors({ outputColorSpace: undefined, ...look }));
    const pages = steps.map(([fragmentShader, { uniforms = {}, defines = {} } = {}], i) => { const w = world("step " + i); w.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ defines, uniforms: { tDiffuse: { value: targets[i].texture }, ...uniforms }, fragmentShader }))); return w; });
    frame(() => { [scene, ...pages].forEach((w, i) => { r.setRenderTarget(i < steps.length ? targets[i] : null); r.render(w, i ? flat : camera); }); r.autoClear = false; more?.(r); r.autoClear = true; });
    const found = picker.pick(stage.views(), 400, 300);
    assert.equal(found.mesh?.name, "hero", String(found));
    return found.place.plain;
  };
  const linear: Look = { isWebGLRenderer: true, outputEncoding: 3000 }, screen: Look = { ...linear, outputEncoding: 3001 }, now = (outputColorSpace: string): Look => ({ isWebGLRenderer: true, outputColorSpace });
  assert.deepEqual([linear, screen, now("srgb"), now("srgb-linear"), { outputColorSpace: "srgb" }, { outputColorSpace: "srgb-linear" }].map(l => shown(l)), [true, false, false, true, false, true]);
  // From r152 on, three.js prints a warning whenever somebody reads the old name.
  let read = 0;
  shown(now("srgb"), [], r => { Object.defineProperty(r, "outputEncoding", { get() { read++; } }); r.render(over, flat); }); picker.pick(stage.views(), 400, 300);
  assert.equal(read, 0);

  // With post-processing the renderer's setting says little: a shader of the game's own has to do it.
  const copy = "gl_FragColor = texture2D(tDiffuse, vUv);", turned = "gl_FragColor = LinearTosRGB(texture2D(tDiffuse, vUv));", pow = (by: string) => `vec3 c = texture2D(tDiffuse, vUv).rgb; gl_FragColor.rgb = pow(c, ${by});`;
  assert.deepEqual([linear, screen].map(l => [copy, copy + "\n#include <encodings_fragment>", turned].map(t => shown(l, [[t]]))), [[true, true, false], [true, false, false]]);
  const turns: Step[] = [[pow("vec3(1.0 / 2.2)")], [pow("1.0 / vec3(2.2)")], [pow("vec3(1.0 / gamma)"), { uniforms: { gamma: { value: 2.2 } } }], ["#define GAMMA 2.2\n" + pow("vec3(1.0 / GAMMA)")], ["const float INV = 1.0 / 2.2;\n" + pow("vec3(INV)")],
    ["vec3 linearToSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }"], [`#ifdef SRGB_TRANSFER\n${turned}\n#endif`, { defines: { SRGB_TRANSFER: "" } }]];
  const leaves: Step[] = [[pow("vec3(1.0 / gamma)"), { uniforms: { gamma: { value: 1 } } }], ["// " + pow("vec3(1.0 / 2.2)")], [`#ifdef SRGB_TRANSFER\n${turned}\n#endif`],
    // The last step of SMAA, a vignette and a strength.
    ["C.xyz = pow(C.xyz, vec3(2.2)); mixed.xyz = pow(mixed.xyz, vec3(1.0 / 2.2));"], ["float v = clamp(pow(16.0 * uv.x * uv.y, 0.25) * 0.45 + 0.55, 0.0, 1.0);"], ["c.rgb * mix(1.0, 1.0 - pow(d, 2.0), 0.45);"]];
  for (const step of turns) assert.equal(shown(linear, [step]), false, step[0]);
  for (const step of leaves) assert.equal(shown(linear, [step]), true, step[0]);
  assert.equal(shown(linear, [[turned], leaves[3]]), false, "smoothed after that");

  // Only the steps that the picture goes through count, and the setting at the time of the draw.
  const flash = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.1 })); over.add(flash);
  assert.equal(shown(screen, [[copy]], r => r.render(over, flat)), true, "a flash over the picture");
  assert.equal(shown(screen, [], r => { r.outputEncoding = 3000; r.render(over, flat); }), false, "a display whose colours are ready");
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

/** Clones of a file in a row, each at its own place. */
const row = (file: any, into: any, places: number[]) => places.map(x => { const o = file.clone(); o.position.x = x; into.add(o); return o; });

test("a level that is built again has the numbers of the first time", async () => {
  tracker.assets.clear();
  const file = await rock(), scene = world(), told: string[] = [];
  let level = new THREE.Group();
  const start = (places: number[], into = scene) => { level.removeFromParent(); level = new THREE.Group(); into.add(level); return row(file, level, places); };
  const first = start([0, 5, 10]); show(scene);
  assert.deepEqual(numbers(first), [2, 3, 4]);
  // Scenery that stays, and an enemy that comes later.
  const [enemy] = row(file, scene, [30]); show(scene);
  assert.deepEqual(numbers([enemy]), [5]);
  tracker.onCopy = (c: any) => told.push(c.id);
  const again = start([0, 5, 10, 15, 20]);
  told.length = 0; show(scene);
  assert.deepEqual([numbers(again), told], [[2, 3, 4, 6, 7], ["rock#2", "rock#3", "rock#4", "rock#6", "rock#7"]], "the copies are told apart anew");
  // Another level with other places has nothing to do with the first one, which has its numbers when it comes back.
  assert.deepEqual([numbers(start([50, 60])), show(scene), numbers(level.children)], [[8, 9], undefined, [8, 9]]);
  assert.deepEqual([start([0, 5]), show(scene), numbers(level.children)].at(-1), [2, 3]);
  // A whole new scene, in a game that draws only now and then: the numbers are right in its first picture.
  const next = world(), few = start([0.2, 5], next); show(next);
  assert.deepEqual(numbers(few), [2, 3]);
  tracker.onCopy = () => {};
});

test("who comes back has the number it had, whatever has happened meanwhile", async () => {
  tracker.assets.clear();
  const file = await rock(), hall = world("hall"), cellar = world("cellar");
  // Two rooms that are loaded together, with rocks at the same places.
  const a = row(file, hall, [0, 5, 10]), b = row(file, cellar, [0, 5]);
  show(hall); show(cellar);
  assert.deepEqual([numbers(a), numbers(b)], [[2, 3, 4], [5, 6]]);
  hall.remove(a[0]); show(hall); show(cellar); show(hall);
  assert.deepEqual([numbers(a.slice(1)), numbers(b)], [[3, 4], [5, 6]], "one was taken away");
  // A page that is made while the hall is not drawn, with a model where the hall has one too.
  const bag = world("bag"), [mine] = row(file, bag, [5]); show(bag);
  assert.deepEqual(numbers([mine]), [3], "it may be the same rock");
  show(hall); show(bag);
  assert.deepEqual([numbers(a.slice(1)), numbers([mine])], [[3, 4], [7]], "it is not");
  // One that the player has clicked keeps its number.
  const box = world("box"), [other] = row(file, box, [10]); show(box);
  tracker.tag(other.getObjectByProperty("isMesh", true)).copy.claimed = true;
  show(hall); show(box);
  assert.deepEqual([numbers(a.slice(1)), numbers([other])], [[3, 4], [4]]);
});

test("scenes that are drawn together count together, whichever is first and however seldom", async () => {
  tracker.assets.clear();
  const file = await rock(), scene = world(), shelf = world("shelf"), [a] = row(file, scene, [0]);
  show(scene); show(scene);
  const [b] = row(file, shelf, [0]);
  for (let i = 0; i < 3; i++) show(shelf, scene);
  assert.deepEqual(numbers([a, b]), [2, 3]);
  for (let i = 0; i < 3; i++) show(shelf);
  const [c] = row(file, shelf, [1]); show(shelf);
  assert.deepEqual(numbers([a, b, c]), [2, 3, 4]);
  show(scene);
  assert.deepEqual(numbers([a]), [2]);
});

test("a copy that grows from nothing has its number again when its level starts again, also among many", async () => {
  tracker.assets.clear();
  const file = await rock(), scene = world(), places = Array.from({ length: 9 }, (_, i) => 5 * i);
  const start = () => { scene.clear(); const all = row(file, scene, places); all[0].scale.setScalar(0); show(scene); return numbers(all); };
  assert.deepEqual([start(), start()], [places, places].map(l => l.map((_, i) => i + 2)));
});

test("meshes built in code start over with their level too", () => {
  tracker.assets.clear(); tracker.wanted.clear();
  const scene = world(), brick = (x: number) => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1.375, 1)); m.name = "Brick"; m.position.x = x; scene.add(m); return m; };
  const first = [0, 2, 4].map(brick);
  show(scene);
  assert.equal(tracker.adoptMade(first[1], () => bytesOf("rock")).copy.id, "Brick#2");
  scene.remove(...first);
  const second = [0, 2, 4, 6].map(brick);
  show(scene);
  assert.deepEqual(numbers(second), [1, 2, 3, 4]);
  scene.remove(second[0]); const more = [8, 0].map(brick); show(scene);
  assert.deepEqual(numbers(more), [5, 1]);
});

test("an object passes its number on only to the one that takes its place", async () => {
  tracker.assets.clear(); tracker.wanted.clear();
  const file = await rock(), scene = world(), { geometry, material } = file.getObjectByProperty("isMesh", true);
  // Pieces of a forest that come and go around the player. Only the trees tell where each one is.
  const piece = (k: number) => { const m = new THREE.InstancedMesh(geometry, material, 8); for (let i = 0; i < 8; i++) m.setMatrixAt(i, new THREE.Matrix4().makeTranslation(k * 40 + i * 4, 0, 0)); scene.add(m); show(scene); return m; };
  const [a, b] = [0, 1].map(piece); scene.remove(a);
  const c = piece(2); scene.remove(c);
  assert.deepEqual(numbers([a, b, c, piece(0)]), [2, 3, 4, 2]);
  // Enemies start at a gate, and their places are set one picture later.
  scene.clear();
  const spawn = (x: number) => { const [o] = row(file, scene, [90]); show(scene); o.position.x = x; show(scene); return o; }, first = [100, 110, 120].map(spawn);
  scene.remove(first[1]); show(scene);
  const n = numbers(first);
  assert.ok(!n.includes(numbers([spawn(130)])[0]));
  // Built in code: walls in rows close to each other, and coins that hover.
  scene.clear();
  const make = (shape: any, x: number, y: number, z: number) => { const m = new THREE.Mesh(shape, material); m.position.set(x, y, z); scene.add(m); return m; }, wall = new THREE.BoxGeometry(8, 3, 0.25), coin = new THREE.CylinderGeometry(0.25, 0.25, 0.0625, 20);
  const entry = (m: any) => (tracker as any).entries.get(m).n, walls = [0, -10].map(z => make(wall, 0, 0, z)); show(scene);
  scene.remove(walls[0]); const next = make(wall, 0, 0, 1.5); show(scene);
  assert.deepEqual([...walls, next].map(entry), [1, 2, 3]);
  let coins: any[] = [];
  for (const up of [0, 0.2, -0.2]) { scene.remove(...coins); coins = [0, 1.5, 3].map((x, i) => make(coin, x, i % 2 ? up : -up, 0)); show(scene); assert.deepEqual(coins.map(entry), [1, 2, 3]); }
});

test("rooms that are built when one enters them end up with numbers of their own", async () => {
  tracker.assets.clear();
  const file = await rock(), rooms = ["hall", "cellar", "attic"].map(n => { const s = world(n); let l: any[] | undefined; return () => { l ??= row(file, s, [0, 5]); show(s); return l; }; }), [hall, cellar, attic] = rooms;
  hall(); cellar(); attic(); cellar(); hall(); attic();
  const all = rooms.map(r => numbers(r()));
  assert.deepEqual([all[0], new Set(all.flat()).size], [[2, 3], 6]);
});

test("the tool leaves a shape alone that the game has not filled in yet, and counts it when it has", () => {
  tracker.assets.clear(); tracker.wanted.clear();
  const scene = world(), beam = new THREE.Mesh(new THREE.BufferGeometry(), paint("beam")), ground = new THREE.Mesh(new THREE.BufferGeometry(), paint("ground"));
  beam.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(90), 3)); beam.visible = false; scene.add(beam, ground);
  show(scene); show(scene);
  assert.deepEqual([beam.geometry.boundingSphere, beam.geometry.boundingBox], [null, null]);
  ground.geometry = new THREE.PlaneGeometry(4, 4); show(scene);
  assert.equal((tracker as any).entries.get(ground).n, 1);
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

test("a stretched slope is described by the face one sees", () => {
  const r = fresh(), scene = world(), camera = eye(), slope = new THREE.Mesh(new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 4), paint("slope"));
  slope.scale.y = 4;
  scene.add(slope);
  frame(() => r.render(scene, camera)); stage.newFrame();
  assert.equal(picker.pick(stage.views(), 400, 300).clicked.facing, "side");
});

test("game timers call a function with the browser's receiver and the given arguments", () => {
  const c = new Clock(), calls: unknown[] = [];
  c.step = 16;
  function ring(this: unknown, name: string) { calls.push([this === globalThis, name]); }
  c.game.setTimeout(ring, 10, "once");
  const id = c.game.setInterval(ring, 12, "again");
  c.frame(16); c.frame(32);
  c.game.clearInterval(id); c.frame(48);
  assert.deepEqual(calls, [[true, "once"], [true, "again"], [true, "again"]]);
});

test("away is up on the screen for a camera that looks straight down, whichever way it is turned", () => {
  for (const up of [[0, 0, -1], [0, 0, 1], [1, 0, 0], [0.6, 0, 0.8]]) {
    const r = fresh(), scene = world(), camera = eye();
    camera.position.set(0, 9, 0); camera.up.set(...up); camera.lookAt(0, 0, 0);
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), paint("crate")));
    frame(() => r.render(scene, camera)); stage.newFrame();
    assert.deepEqual(picker.pick(stage.views(), 400, 300).place.away.map((v: number) => +v.toFixed(3) || 0), up);
  }
});
