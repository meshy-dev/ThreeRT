import assert from "node:assert/strict";
import { test } from "node:test";
import { RasterOptionsState } from "../../webgpu/entry/raster-options.ts";

test("arming the FSR presenter does not turn on either effect", () => {
  const options = new RasterOptionsState({ fsrLive: 1 }, 3);
  assert.deepEqual(options.get(), {
    upscaler: "off", frameGeneration: false, renderScale: .75,
    upscalingAvailable: true, frameGenerationAvailable: true,
  });
  assert.equal(options.set({ frameGeneration: true }).upscaler, "off");
  assert.equal(options.set({ upscaler: "fsr" }).frameGeneration, true);
  assert.equal(options.set({ frameGeneration: false }).upscaler, "fsr");
  assert.equal(options.set({ upscaler: "off" }).frameGeneration, false);
});

test("missing interpolation support and invalid scales reject the whole update", () => {
  const opts = new RasterOptionsState({ frameGeneration: 1 }, 1);
  const start = opts.get();
  assert.equal(start.frameGeneration, false);
  assert.throws(() => opts.set({ upscaler: "fsr", frameGeneration: true }), /unavailable/);
  for (const scale of [Number.NaN, Infinity, .49, 1.01])
    assert.throws(() => opts.set({ upscaler: "fsr", renderScale: scale }), RangeError);
  assert.deepEqual(opts.get(), start);
  assert.equal(opts.set({ upscaler: "fsr", renderScale: .67 }).renderScale, .67);
  const fgOnly = new RasterOptionsState({ frameGeneration: 1, upscaler: "fsr" }, 2);
  assert.equal(fgOnly.get().frameGeneration, true);
  assert.equal(fgOnly.get().upscaler, "off");
  assert.throws(() => fgOnly.set({ upscaler: "fsr" }), /unavailable/);
});
