// An LED screen's cells under a pixel's footprint: a white picture on a screen of 320 x 160 cells, 8 m wide, seen
// from 24 m and from the side, where a pixel holds several cells each way. One ray would show a cell's lit middle or
// its dark edge by chance (and the two grids beat); the footprint shows the cells' mean. One ray a pixel against
// many: 0.040 (0.58 unfiltered). Many against eight times the resolution: 0.013 (0.032 unfiltered).
import { DataTexture, LedScreenMaterial, Mesh, PlaneGeometry } from "@threert/scene";
import { camera, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "footprint/led", features: ["material-library", "footprint", "emissive"], reference: "converged", temporal: false, spp: 64,
    metric: { kind: "radiance", region: [0.3, 0.3, 0.7, 0.7], expected: 6.812, tolerance: 0.04 },
  prefiltered: { region: [0.3, 0.3, 0.7, 0.7], oneRay: 0.08, converged: 0.03 },
};

export default function () {
  const scene = sceneWithSky(0);
  const white = new DataTexture(1, 1, new Uint8Array([255, 255, 255, 255]), "srgb");
  const screen = new Mesh(new PlaneGeometry(8, 4), new LedScreenMaterial({ map: white, intensity: 10, led: 1, plasma: 0 }));
  screen.position.set(0, 2, 0);
  return result(scene, camera(scene, [10, 2, 22], [0, 2, 0]), [screen]);
}
