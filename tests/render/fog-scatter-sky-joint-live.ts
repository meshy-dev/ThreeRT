// fog/scatter-sky under a joint denoiser (MetalFX's denoised scaler, where the platform has it) at half the render
// scale: the fog's light is the denoiser's overlay, from the fog's volume, and not in the signal it denoises. Before
// a black wall: of the sun's disc the upper half grazes an upright wall, a thousandth of a nit in rare samples, of
// which that denoiser made a sixth of a white wall's value (0.5352 for this ratio; with the denoiser handed the whole
// frame as overlay 0.4639). The fog's light is what is tested here.
import { Mesh, PlaneGeometry } from "@threert/scene";
import { WALL, fogBefore, test as base } from "./fog-scatter-sky.ts";
import { lambert, type TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "fog/scatter-sky-joint-live", temporal: true, live: 240, scale: 0.5, reconstruction: "metalfx-denoised" };

export default function () {
  const wall = new Mesh(new PlaneGeometry(100, 200), lambert(0, "wall"));
  wall.name = "wall";
  wall.position.set(-50, 0, -WALL);
  return fogBefore([wall]);
}
