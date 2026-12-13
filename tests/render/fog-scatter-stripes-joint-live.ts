// fog/scatter-stripes under a joint denoiser (MetalFX's denoised scaler, where the platform has it) at half the render
// scale: the fog's light is the denoiser's overlay and takes neither the stripes nor their albedo. (Twice the base's
// tolerance: of the grazing sun's rare samples on the bright strips that denoiser makes a few per cent of the value,
// fog/scatter-sky-joint-live.)
import def, { test as base } from "./fog-scatter-stripes.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "fog/scatter-stripes-joint-live", metric: { ...base.metric, tolerance: 0.08 }, temporal: true, live: 240, scale: 0.5, reconstruction: "metalfx-denoised" };

export default def;
