import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { VisibilityPass } from "../src/hybrid/pass.ts";

const { shade } = VisibilityPass.prototype as unknown as { shade(this: unknown, ...args: unknown[]): void };

/** A scene that counts the walks through it, and what the pass has when it draws the picture. */
function stage(scene = new T.Scene()) {
  const box = new T.Mesh(), child = new T.Object3D(), camera = new T.PerspectiveCamera(), walks: T.Object3D[] = [];
  child.position.y = 1;
  scene.add(box.add(child));
  scene.updateMatrixWorld();
  box.updateMatrixWorld = function (force) {
    walks.push(this);
    T.Mesh.prototype.updateMatrixWorld.call(this, force);
  };
  const renderer = { contextNode: 1, shadowMap: { enabled: true }, getRenderTarget: () => null, getMRT: () => null };
  /** What Three does as it starts a render, in its order. */
  const render = (eye: T.Camera = camera) => {
    if (scene.matrixWorldAutoUpdate === true) scene.updateMatrixWorld();
    if (eye.parent === null && eye.matrixWorldAutoUpdate === true) eye.updateMatrixWorld();
    scene.onBeforeRender(renderer as never, scene, eye, null as never, null as never, null as never);
    box.onBeforeRender(renderer as never, scene, eye, box.geometry, box.material as T.Material, null as never);
  };
  const view = { stats: {}, variant: {}, on: {}, collect: undefined as unknown };
  const pass = {
    renderer, meshes: { batched: false, spare: {} }, features: { parts: {} }, lighting: { state: {} },
    context: () => 2, depthSeed: () => undefined, drawScene: () => render(),
  };
  return { scene, box, child, camera, walks, render, view, draw: () => shade.call(pass, scene, camera, view), renderer };
}
const place = (o: T.Object3D) => o.matrixWorld.elements.slice(12, 14);

test("the picture shows the scene where the rays met it, without another walk through it", () => {
  const { scene, box, child, camera, walks, draw, render } = stage();
  box.position.x = 3;
  scene.updateMatrixWorld();
  walks.length = 0;
  camera.position.z = 5;
  for (let frame = 0; frame < 3; frame++) draw();
  assert.equal(walks.length, 0);
  assert.deepEqual([place(box), place(child)], [[3, 0], [3, 1]]);
  assert.equal(camera.matrixWorld.elements[14], 5, "the camera is Three's to place");
  assert.equal(scene.matrixWorldAutoUpdate, true);
  assert.ok(!Object.hasOwn(scene, "updateMatrixWorld"));
  // The next render of the application is one like any other.
  box.position.x = 4;
  render();
  assert.equal(walks.length, 1);
  assert.deepEqual(place(child), [4, 1]);
});

for (const from of ["scene", "mesh"] as const) test(`what a callback of the ${from} renders places the scene as ever`, () => {
  const { scene, box, child, walks, draw, render } = stage(), seen: number[][] = [];
  const object: T.Object3D = from === "scene" ? scene : box;
  let inside = false;
  object.onBeforeRender = () => {
    if (inside) return void seen.push(place(child));
    inside = true;
    assert.equal(scene.matrixWorldAutoUpdate, true);
    child.position.y = 7;
    render(new T.PerspectiveCamera());
    child.position.y = 1;
    render(new T.PerspectiveCamera());
    inside = false;
  };
  draw();
  assert.deepEqual(seen, [[0, 7], [0, 1]]);
  assert.equal(walks.length, 2);
});

test("a picture that fails gives the scene back, before and after the walk", () => {
  const { scene, box, walks, draw, render, renderer, view } = stage();
  scene.onBeforeRender = () => { throw new Error("no picture"); };
  assert.throws(draw, /no picture/);
  assert.ok(!Object.hasOwn(scene, "updateMatrixWorld"));
  scene.onBeforeRender = () => {};
  Object.defineProperty(view, "variant", { get() { throw new Error("no program"); } });
  assert.throws(draw, /no program/);
  assert.ok(!Object.hasOwn(scene, "updateMatrixWorld"));
  assert.equal(renderer.contextNode, 1);
  box.position.x = 2;
  render();
  assert.equal(walks.length, 1);
  assert.deepEqual(place(box), [2, 0]);
});

test("an application that places the scene itself keeps doing so", () => {
  const { scene, box, walks, draw } = stage();
  scene.matrixWorldAutoUpdate = false;
  box.position.x = 6;
  draw();
  assert.equal(walks.length, 0);
  assert.deepEqual(place(box), [0, 0]);
  scene.onBeforeRender = () => scene.updateMatrixWorld();
  draw();
  assert.equal(walks.length, 1);
  assert.deepEqual(place(box), [6, 0]);
  assert.equal(scene.matrixWorldAutoUpdate, false);
});

test("a scene with a walk of its own has it back, also one that a callback has set", () => {
  class Own extends T.Scene {
    calls = 0;
    override updateMatrixWorld(force?: boolean) {
      this.calls++;
      super.updateMatrixWorld(force);
    }
  }
  const own = new Own(), inherited = stage(own);
  own.calls = 0;
  inherited.draw();
  assert.equal(own.calls, 0);
  own.updateMatrixWorld();
  assert.equal(own.calls, 1);

  const { scene, walks, draw } = stage();
  let calls = 0;
  const first = () => { calls++; }, second = () => {};
  Object.defineProperty(scene, "updateMatrixWorld", { value: first, configurable: true, enumerable: false, writable: false });
  const before = Object.getOwnPropertyDescriptor(scene, "updateMatrixWorld");
  draw();
  assert.deepEqual(Object.getOwnPropertyDescriptor(scene, "updateMatrixWorld"), before);
  assert.equal(calls, 0);
  scene.onBeforeRender = () => { Object.defineProperty(scene, "updateMatrixWorld", { value: second, configurable: false }); };
  draw();
  assert.equal(scene.updateMatrixWorld, second);
  // One that cannot be taken away is called.
  scene.onBeforeRender = () => {};
  draw();
  assert.equal(scene.updateMatrixWorld, second);
  assert.equal(walks.length, 0);
});

test("a compile places the scene, which nobody has done before", () => {
  const { box, walks, draw, view } = stage();
  view.collect = () => {};
  box.position.x = 8;
  draw();
  assert.equal(walks.length, 1);
  assert.deepEqual(place(box), [8, 0]);
});
