import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "three/webgpu";
import { mrt, pass, renderOutput, vec4 } from "three/tsl";
import { HybridViews } from "../src/hybrid/views.ts";
import { RasterReconstruction } from "../../../webgpu/entry/raster.ts";

function fixture() {
  const renderer = { getMRT: () => current } as T.WebGPURenderer;
  let current: T.MRTNode | null = null;
  const builder = { renderer } as unknown as T.NodeBuilder;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "__native");
  Object.defineProperty(globalThis, "__native", { configurable: true, value: { gpu: {} } });
  try {
    const views = {} as ConstructorParameters<typeof RasterReconstruction>[1];
    const raster = new RasterReconstruction(renderer, views, {});
    const motion = current = raster["motion"];
    const material = new T.NodeMaterial();
    material.fog = false;
    material.fragmentNode = vec4(.75);
    return { raster, motion, builder, material, leave: () => { current = null; } };
  } finally {
    if (previous) Object.defineProperty(globalThis, "__native", previous);
    else Reflect.deleteProperty(globalThis, "__native");
  }
}

test("the complete HDR input graph sees the render size, independent of the canvas and final quad", () => {
  const { raster } = fixture();
  raster["scale"] = .75;
  const size = () => raster.inputSize(new T.Vector2(2944, 1440)).toArray();
  assert.deepEqual(size(), [2944, 1440]);
  raster["withInputSize"](() => {
    assert.deepEqual(size(), [2208, 1080]);
    const aux = raster.inputSize(new T.Vector2(2944, 1440)).multiplyScalar(.5).floor();
    assert.deepEqual(aux.toArray(), [1104, 540]);
    raster["withInputSize"](() => assert.deepEqual(size(), [2208, 1080]));
    assert.deepEqual(size(), [2208, 1080]);
  });
  assert.deepEqual(size(), [2944, 1440]);
});

test("size is rounded once, stays positive and is restored if the input graph fails", () => {
  const { raster } = fixture();
  raster["scale"] = 2 / 3;
  const size = () => raster.inputSize(new T.Vector2(2945, 1)).toArray();
  assert.throws(() => raster["withInputSize"](() => {
    assert.deepEqual(size(), [1963, 1]);
    throw new Error("failed HDR draw");
  }), /failed HDR draw/);
  assert.deepEqual(size(), [2945, 1]);
});

test("a custom color-only volume preserves the surface velocity and its original color path", () => {
  const { material, raster, motion, builder } = fixture();
  const color = vec4(.25);
  material.transparent = true;
  material.depthWrite = false;
  const original = material.setupOutput = () => color;
  raster.drawFragment(material, () => {
    const result = material.setupOutput(builder, vec4(1)) as T.MRTNode;
    assert.equal(result.get("output"), color);
    assert.equal(motion.getBlendMode("velocity").blending, T.NormalBlending);
    assert.deepEqual((result.get("velocity") as T.ConstNode<"vec4", T.Vector4>).value.toArray(), [0, 0, 0, 0]);
  });
  assert.equal(material.setupOutput, original);
});

test("opaque fragment nodes get motion only for the selected pass, including after a failed draw", () => {
  const { material, raster, motion, builder, leave } = fixture();
  const color = vec4(.5);
  const own = mrt({ output: color, other: vec4(1) });
  const original = material.setupOutput;
  assert.throws(() => raster.drawFragment(material, () => {
    const result = material.setupOutput(builder, color) as T.MRTNode;
    assert.equal(result.get("velocity"), motion.get("velocity"));
    assert.equal(material.setupOutput(builder, own), own);
    leave();
    assert.equal(material.setupOutput(builder, color), color);
    throw new Error("failed draw");
  }), /failed draw/);
  assert.equal(material.setupOutput, original);
  assert.equal(Object.hasOwn(material, "setupOutput"), false);
});

test("a world that becomes ineligible regains its own targets and can opt back in", () => {
  const renderer = { domElement: { width: 1280, height: 720 } } as T.WebGPURenderer;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "__native");
  Object.defineProperty(globalThis, "__native", { configurable: true, value: { gpu: { rasterCapabilities: () => 3 } } });
  try {
    const raster = new RasterReconstruction(renderer, new HybridViews(), { upscaler: "fsr" });
    const world = pass(new T.Scene(), new T.PerspectiveCamera());
    const material = new T.NodeMaterial();
    const tone = renderOutput(world.getTextureNode(), T.ACESFilmicToneMapping);
    material.fragmentNode = tone;
    const quad = new T.QuadMesh(material);
    const start = world.renderTarget.textures.slice();
    const color = tone.colorNode;
    const attached = () => {
      assert.ok(world.getMRT());
      assert.equal(world.renderTarget.textures.length, start.length + 1);
      assert.notEqual(quad.material, material);
    };
    const detached = () => {
      assert.equal(world.getMRT(), null);
      assert.deepEqual(world.renderTarget.textures, start);
      assert.equal(quad.material, material);
      assert.equal(tone.colorNode, color);
    };
    raster.draw(quad, attached);
    world.setResolutionScale(.5);
    raster.draw(quad, detached);
    assert.equal(world.getResolutionScale(), .5);
    world.setResolutionScale(1);
    raster.draw(quad, attached);
    raster.options.set({ upscaler: "off" });
    raster.draw(quad, detached);
    raster.dispose();
  } finally {
    if (previous) Object.defineProperty(globalThis, "__native", previous);
    else Reflect.deleteProperty(globalThis, "__native");
  }
});
