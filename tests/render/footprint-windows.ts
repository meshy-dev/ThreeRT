// Facade windows under a pixel's footprint: a lit facade along the view under a black sky, so all the light is the
// rooms' behind the glass. Far along it a pixel holds a window's frames, then whole windows: it shows the glass by its
// share of the footprint and the windows it holds each by its part of it. One ray a pixel against many: 0.32 (0.55
// unfiltered: at the far end 0.6 against 1.5). Many against eight times the resolution: 0.078 (0.022 unfiltered): a
// footprint's mean, averaged again over the pixel, is a little softer than the pixel's own mean, as a mip is.
import { Mesh, PlaneGeometry, SurfaceMaterial, facadeWindows } from "@threert/scene";
import { camera, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "footprint/windows", features: ["material-library", "footprint", "emissive"], reference: "converged", temporal: false, spp: 64,
    metric: { kind: "radiance", region: [0.05, 0.15, 0.6, 0.75], expected: 0.1506, tolerance: 0.04 },
  prefiltered: { region: [0.05, 0.15, 0.6, 0.75], oneRay: 0.4, converged: 0.11 },
};

export default function () {
  const scene = sceneWithSky(0);
  const windows = facadeWindows({ floorHeight: 3, bayWidth: 2.4, windowWidth: 1.5, windowHeight: 1.6, groundHeight: 0, sill: 0.9, litChance: 0.6, brightness: 10, top: 30, seed: 1 });
  const wall = new Mesh(new PlaneGeometry(240, 30), new SurfaceMaterial({ color: [0.5, 0.5, 0.5], roughness: 0.8, windows }));
  wall.rotation.y = Math.PI / 2;
  wall.position.set(-6, 15, -120);
  return result(scene, camera(scene, [0, 1.7, 0], [-6, 9, -70]), [wall]);
}
