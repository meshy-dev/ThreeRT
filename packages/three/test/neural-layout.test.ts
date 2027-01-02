import assert from "node:assert/strict";
import { test } from "node:test";
import { channels, packShader, parseModel, type Layout } from "../src/neural/layout.ts";

const layout: Layout = { origin: [0, 0.2, 0], inputs: [
  { from: "luminance", scale: 1 }, { from: "color", scale: 2 }, { from: "position", scale: 4 }, { from: "conditions", scale: 4, count: 5 },
] };

test("a layout's channels are its numbers for each cell of 4 x 4 pixels", () => {
  assert.equal(channels(layout), 16 + 3 * 4 + 3 + 5);
});

test("the shader packs as many channels as there are", () => {
  const code = packShader(layout, 480, 270, 960);
  assert.match(code, /@compute/);
  assert.match(code, /conditions/);
});

test("a model file comes apart into what was put together", () => {
  const json = new TextEncoder().encode(JSON.stringify({ name: "a", layout, width: 64, height: 32 })), spec = Uint8Array.of(1, 2, 3), weights = Uint8Array.of(4, 5);
  const file = new Uint8Array(20 + json.length + 5);
  file.set(new TextEncoder().encode("THREERTN"));
  new Uint32Array(file.buffer, 8, 3).set([json.length, 3, 2]);
  file.set(json, 20); file.set(spec, 20 + json.length); file.set(weights, 23 + json.length);
  const model = parseModel(file);
  assert.deepEqual([model.name, model.width, model.height, [...model.spec], [...model.weights]], ["a", 64, 32, [1, 2, 3], [4, 5]]);
  assert.deepEqual(model.layout, layout);
  assert.throws(() => parseModel(Uint8Array.of(1, 2, 3)));
});
