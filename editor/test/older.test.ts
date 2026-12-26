// Games with an older three.js: what the editor does without the functions that came later. Many pages load r128 from a CDN.
// The tests run on today's three.js, with those functions taken away. This file has a process of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readGLB } from "../asset/glb.ts";
import { loadModel } from "../asset/model.ts";
import { applyPlan, type Plan } from "../asset/plan.ts";

Object.assign(globalThis, { self: globalThis, location: { href: "http://game/index.html" }, requestAnimationFrame: () => 0 });
const load = (name: string): Promise<any> => import(name);
const [{ Tracker }, { Swapper }, { Colliders }, { Placer, ladder }, { Stage }, { Clock }, { FreeCamera }, { saveMesh }, { isGL, numberAt, pointOf, tooOld }] = await Promise.all(["track", "swap", "physics", "place", "stage", "clock", "free", "made", "older"].map(n => load(`../game/${n}.ts`)));
const THREE = await load("three/webgpu");

const { makeTranslation } = THREE.Matrix4.prototype;
// Until r152 it took three numbers and nothing else.
THREE.Matrix4.prototype.makeTranslation = function (x: number, y: number, z: number) { return makeTranslation.call(this, +x, +y, +z); };
for (const kind of [THREE.BufferAttribute, THREE.InterleavedBufferAttribute]) delete kind.prototype.getComponent;

/** What tells WebGLRenderer of r128 from others: it has no flag. */
const old = () => ({ domElement: {}, capabilities: { isWebGL2: true }, getContext() {}, render() {}, clear() {}, setAnimationLoop() {}, shadowMap: {}, info: {} });

test("an older WebGLRenderer is known by what it has, and nothing else is taken for one", () => {
  assert.ok(isGL(old()));
  assert.ok(isGL({ isWebGLRenderer: true }));
  assert.ok(!isGL(Object.create(THREE.WebGPURenderer.prototype)));
  // These announce themselves to the same listener.
  for (const other of [new THREE.Scene(), new THREE.Mesh(), {}, { render() {} }]) assert.ok(!isGL(other));
});

test("the pictures of an older WebGLRenderer are kept, so that a click finds what is in them", () => {
  const bus = (globalThis as any).__THREE_DEVTOOLS__ = new EventTarget(), stage = new Stage(new Clock()), r = old(), { render } = r;
  stage.install();
  bus.dispatchEvent(new CustomEvent("observe", { detail: r }));
  assert.notEqual(r.render, render);
});

test("numbers in a buffer are read as the shader gets them", () => {
  const plain = new THREE.BufferAttribute(new Float32Array([1, 2, 3, 4, 5, 6]), 3), bytes = new THREE.BufferAttribute(new Uint8Array([0, 51, 255, 255]), 4, true), signed = new THREE.BufferAttribute(new Int8Array([-128, 127]), 2, true);
  assert.equal(numberAt(new THREE.BufferAttribute(new Float32Array([-3]), 1, true), 0, 0), -3, "a float is no share");
  const mixed = new THREE.InterleavedBuffer(new Float32Array([9, 9, 1, 2, 9, 9, 3, 4]), 4), part = new THREE.InterleavedBufferAttribute(mixed, 2, 2);
  assert.deepEqual([numberAt(plain, 1, 0), numberAt(plain, 1, 2)], [4, 6]);
  assert.deepEqual([0, 1, 2].map(k => numberAt(bytes, 0, k)), [0, 0.2, 1]);
  assert.deepEqual([0, 1].map(k => numberAt(signed, 0, k)), [-1, 1]);
  assert.deepEqual([numberAt(part, 0, 1), numberAt(part, 1, 0)], [2, 3]);
});

test("a vertex is where its bones have put it", () => {
  const geometry = new THREE.BoxGeometry(2, 2, 2), v = new THREE.Vector3(), stiff = { geometry }, lifted = { geometry, isSkinnedMesh: true, boneTransform: (_: number, to: any) => to.addScalar(5) };
  assert.deepEqual(pointOf(stiff, 0, v).toArray(), [1, 1, 1]);
  assert.deepEqual(pointOf(lifted, 0, v).toArray(), [6, 6, 6]);
});

test("bones that a file has as whole numbers count for what they are", () => {
  const geometry = new THREE.BufferGeometry(), bytes = new THREE.BufferAttribute(new Uint8Array([255, 0, 0, 0]), 4, true), swapper = new Swapper(new Tracker());
  geometry.setAttribute("skinWeight", bytes); geometry.setAttribute("color", bytes);
  swapper.prepare({ geometry });
  assert.deepEqual([...geometry.attributes.skinWeight.array], [1, 0, 0, 0]);
  assert.equal(geometry.attributes.color, bytes);
});

test("a three.js that is too old is left alone, and a click says so", () => {
  assert.equal(tooOld(), undefined);
  assert.match(tooOld("124")!, /is r124, and the editor needs r125 or newer/);
  assert.equal(tooOld("125"), undefined);
});

test("an object built in code is read, changed, moved and put back", () => {
  const tracker = new Tracker(), swapper = new Swapper(tracker), scene = new THREE.Scene(), crate = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x808080 }));
  tracker.install(Tracker.listen());
  const placer = new Placer(tracker, new Colliders((g: any) => tracker.original(g)));
  crate.position.set(1, 2, 3); scene.add(crate); scene.updateMatrixWorld();
  const { asset, copy, node, primitive } = tracker.adoptMade(crate, saveMesh)!, model = loadModel(saveMesh(crate));
  assert.equal(readGLB(saveMesh(crate)).json.meshes!.length, 1);
  assert.equal(model.parts[0].position.length, 72);
  const plan: Plan = { add: [{ op: "scale", height: 2 }, { op: "move", right: 2, up: 0.5, turn: 90 }] };
  const steps = applyPlan([], plan, ["Part"], { on: [copy.id], things: { object: ladder(crate, `${node}/${primitive}`)[0].thing } }), show = (list: typeof steps) => tracker.silently(() => { swapper.prepareChange(asset, list).show(); placer.show(asset, list, swapper.waiting); });
  show(steps); scene.updateMatrixWorld();
  assert.ok(new THREE.Vector3(3, 2.5, 3).distanceTo(crate.position) < 1e-6, crate.position.toArray().join());
  show([]);
  assert.deepEqual(crate.position.toArray(), [1, 2, 3]);
});

test("the sky goes along with the player's own camera", () => {
  const camera = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100), sky = new THREE.Mesh(new THREE.SphereGeometry(50)), scene = new THREE.Scene().add(camera, sky);
  sky.position.y = 1; scene.updateMatrixWorld();
  const free = new FreeCamera({ camera, world: camera.matrixWorld.elements, lens: camera.projectionMatrix.elements });
  free.move(2, 0, 3);
  const back = free.put([sky]);
  scene.updateMatrixWorld();
  assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(sky.matrixWorld).toArray(), [2, 1, -3]);
  back(); scene.updateMatrixWorld();
  assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(sky.matrixWorld).toArray(), [0, 1, 0]);
});
