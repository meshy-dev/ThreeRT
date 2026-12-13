// fog/scatter-sky's light before the sky under a joint denoiser (MetalFX's denoised scaler, where the platform has
// it) at half the render scale, over one 8 x 8 block of pixels. The sky is that denoiser's overlay, which it does not
// denoise: with the camera rays' samples of the fog in it (a sample on half the tiles a frame, the same tiles every
// frame at one sample a frame) the block read 0.6026 and the one beside it nothing. The fog's volume is even.
import def, { SKY, test as base } from "./fog-scatter-sky.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = {
  ...base, id: "fog/scatter-sky-radiance-joint-live", temporal: true, live: 240, scale: 0.5, reconstruction: "metalfx-denoised",
  metric: { kind: "radiance", region: [0.65, 0.445, 0.7, 0.53], expected: SKY, tolerance: 0.03 }, note: undefined,
};

export default def;
