import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as T from "three/webgpu";
import { context, pass, renderOutput } from "three/tsl";
import { HybridViews } from "../../../packages/three/src/hybrid/views.ts";
import { RasterOptionsState } from "../../../webgpu/entry/raster-options.ts";
import { RasterReconstruction } from "../../../webgpu/entry/raster.ts";

const before = Object.getOwnPropertyDescriptor(globalThis, "__native");
afterEach(() => before ? Object.defineProperty(globalThis, "__native", before) : Reflect.deleteProperty(globalThis, "__native"));
const host = (rasterFrame = () => {}) =>
  Object.defineProperty(globalThis, "__native", { configurable: true, value: { gpu: { rasterFrame } } });

test("each effect is asked for alone, and a request says what the host has", () => {
  let has = 0;
  const options = new RasterOptionsState({ frameGeneration: 1 }, () => has);
  assert.deepEqual(options.get(), { upscaler: "off", renderScale: 2/3, frameGeneration: true,
    upscalingAvailable: false, frameGenerationAvailable: false });
  assert.equal(options.generates, false);
  // The window and its presenter come after the first lines of the page.
  has = 2;
  assert.equal(options.generates, true);
  assert.equal(options.set({ upscaler: "auto" }).upscalingAvailable, false);
  assert.equal(options.scale, 0);
  has = 3;
  assert.equal(options.scale, 2/3);
  assert.equal(options.set({ frameGeneration: false }).upscaler, "auto");
  assert.equal(options.generates, false);
  options.refuse(1);
  assert.equal(options.scale, 0);
  assert.equal(options.get().upscalingAvailable, false);
});

test("one wrong value leaves all of them as they were", () => {
  const options = new RasterOptionsState({ upscaler: "fsr", renderScale: .75 }, () => 3), start = options.get();
  for (const renderScale of [Number.NaN, Infinity, .33, 1.01])
    assert.throws(() => options.set({ upscaler: "off", renderScale }), RangeError);
  assert.throws(() => options.set({ renderScale: .5, upscaler: "other" as "fsr" }), TypeError);
  assert.throws(() => options.set({ renderScale: .5, frameGeneration: 1 as unknown as boolean }), TypeError);
  assert.deepEqual(options.get(), start);
});

function scene(settings = { upscaler: "fsr" }, parameters: object = {}) {
  const renderer = { domElement: { width: 2944, height: 1440 }, contextNode: context({}), samples: 4, ...parameters } as unknown as T.WebGPURenderer;
  const options = new RasterOptionsState(settings, () => 3), raster = new RasterReconstruction(renderer, new HybridViews(), options);
  const world = pass(new T.Scene(), new T.PerspectiveCamera()), tone = renderOutput(world.getTextureNode(), T.ACESFilmicToneMapping);
  const material = new T.NodeMaterial();
  material.fragmentNode = tone;
  return { options, raster, world, tone, material, quad: new T.QuadMesh(material) };
}

test("all that feeds the HDR picture sees the size of the input, the canvas and its quad that of the display", () => {
  host();
  const { raster, options, quad } = scene();
  const size = (w = 2944, h = 1440) => raster.inputSize(new T.Vector2(w, h)).toArray();
  options.set({ renderScale: .75 });
  raster.draw(quad, () => {
    assert.deepEqual(size(), [2944, 1440]);
    raster["withInputSize"](() => {
      assert.deepEqual(size(), [2208, 1080]);
      raster["withInputSize"](() => assert.deepEqual(size(), [2208, 1080]));
      assert.deepEqual(size(2945, 1), [2208, 1]);
    });
    assert.throws(() => raster["withInputSize"](() => { throw new Error("lost"); }), /lost/);
    assert.deepEqual(size(), [2944, 1440]);
  });
});

test("a world that is no longer fit has its own targets back, and can come again", () => {
  host();
  const { options, raster, world, tone, material, quad } = scene(), start = world.renderTarget.textures.slice(), color = tone.colorNode;
  const attached = () => {
    assert.ok(world.getMRT());
    assert.equal(world.renderTarget.textures.length, start.length + 1);
    assert.notEqual(quad.material, material);
    assert.equal(world.renderTarget.samples, 0);
  };
  const detached = () => {
    assert.equal(world.getMRT(), null);
    assert.deepEqual(world.renderTarget.textures, start);
    assert.equal(quad.material, material);
    assert.equal(tone.colorNode, color);
    assert.equal(world.renderTarget.samples, 4);
  };
  raster.draw(quad, attached);
  world.setResolutionScale(.5);
  raster.draw(quad, detached);
  world.setResolutionScale(1);
  raster.draw(quad, attached);
  options.set({ upscaler: "off" });
  raster.draw(quad, detached);
  raster.dispose();
});

test("a quad over the finished picture does not take the world apart", () => {
  host();
  const { raster, world, quad } = scene(), fade = new T.QuadMesh(new T.MeshBasicNodeMaterial());
  raster.draw(quad, () => {});
  const motion = world.getMRT(), { textures } = world.renderTarget, count = textures.length;
  let drawn = 0;
  raster.draw(fade, () => { drawn++; });
  assert.equal(drawn, 1);
  assert.equal(world.getMRT(), motion);
  assert.equal(textures.length, count);
});

test("depth that the upscaler would misread stays with the plain draw", () => {
  host();
  for (const key of ["reversedDepthBuffer", "logarithmicDepthBuffer"]) {
    const { raster, world, quad } = scene(undefined, { [key]: true });
    raster.draw(quad, () => assert.equal(world.getMRT(), null));
  }
});

test("a host that refuses loses one picture, not the game", () => {
  host(() => { throw new Error("no provider"); });
  const { options, raster, world, quad } = scene({ upscaler: "off" }, { backend: { get: () => undefined } });
  world.renderTarget.depthTexture ??= new T.DepthTexture(1, 1);
  options.set({ frameGeneration: true });
  world.updateBefore = () => undefined;
  let drawn = 0;
  raster.draw(quad, () => { drawn++; world.updateBefore(undefined as never); });
  assert.equal(options.get().frameGenerationAvailable, false);
  raster.draw(quad, () => { drawn++; assert.equal(world.getMRT(), null); });
  assert.equal(drawn, 2);
});

test("a canvas that is drawn twice in a frame has one frame generated from it", () => {
  let sent = 0;
  host(() => { sent++; });
  const { options, raster, world, quad } = scene({ upscaler: "off" }, { backend: { get: () => undefined } });
  world.renderTarget.depthTexture ??= new T.DepthTexture(1, 1);
  world.updateBefore = () => undefined;
  options.set({ frameGeneration: true });
  raster.draw(quad, () => { world.updateBefore(undefined as never); });
  // Three leaves the world out of the second draw.
  raster.draw(quad, () => {});
  assert.equal(sent, 1);
});
