import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "three/webgpu";
import { context, mrt, vec4 } from "three/tsl";
import { displayPeriod, subpixel, ViewInput } from "../src/hybrid.ts";
import { flow } from "../src/three-compat.ts";

test("the samples of a pixel stay inside it, and a smaller input takes more of them", () => {
  assert.deepEqual([1, 1.5, 2, 3].map(displayPeriod), [8, 18, 32, 72]);
  const period = displayPeriod(1.5), places = Array.from({ length: period }, (_, i) => subpixel(i, period));
  assert.ok(places.flat().every(x => x > -0.5 && x < 0.5));
  assert.equal(new Set(places.map(String)).size, period);
  assert.deepEqual(subpixel(period, period), places[0]);
});

test("the renderer's own context comes along, is kept between frames and is back after a failed draw", () => {
  const input = new ViewInput(color => color), ao = vec4(1), own = context({ ao });
  const renderer = { contextNode: own } as unknown as T.WebGPURenderer;
  const during = () => input.draw(renderer, -1, () => renderer.contextNode);
  const first = during();
  assert.notEqual(first, own);
  assert.equal(flow(first).ao, ao);
  assert.equal(typeof flow(first).getTextureBias, "function");
  // A new context would compile every material again.
  assert.equal(during(), first);
  assert.throws(() => input.draw(renderer, 0, () => { throw new Error("lost"); }), /lost/);
  assert.equal(renderer.contextNode, own);
  renderer.contextNode = context({});
  assert.notEqual(during(), first);
});

test("a material that writes its own color gets the other outputs while it is built, and nothing of it stays", () => {
  new ViewInput(color => color);
  const built: T.Node[] = [], color = vec4(.25), more = mrt({ output: color, velocity: vec4(0) });
  const builder = (getFragmentOutput?: (color: T.Node) => T.Node) => ({
    context: { getFragmentOutput }, renderer: { getRenderTarget: () => null, getMRT: () => null, depth: false }, clippingContext: null,
    addStack() {}, removeStack: () => null, addFlow() {}, getOutputType: () => "vec4",
    stack: { set outputNode(node: T.Node) { built.push(node); } },
  }) as unknown as T.NodeBuilder;
  const build = (material: T.NodeMaterial, add?: (color: T.Node) => T.Node) => {
    material.setupVertex = () => color as never;
    material.setupObserver = () => null as never;
    material.setupHardwareClipping = () => {};
    material.setup(builder(add));
    return built.at(-1)!;
  };
  const material = new T.NodeMaterial();
  material.fog = false;
  material.fragmentNode = color;
  let asked: T.Node | undefined;
  assert.equal(build(material, c => (asked = c, more)), more);
  assert.ok(asked);
  assert.equal(Object.hasOwn(material, "setupOutput"), false);
  assert.notEqual(build(material), more);
  // Its own last step counts, and is there again when the program is made.
  const last = vec4(.5), setupOutput = material.setupOutput = () => last;
  assert.equal(build(material, c => (asked = c, more)), more);
  assert.equal(asked, last);
  assert.equal(material.setupOutput, setupOutput);
  // Outputs of its own stay as they are.
  const outputs = mrt({ output: color, other: vec4(1) });
  material.setupOutput = () => outputs as never;
  assert.equal(build(material, () => more), outputs);
});
